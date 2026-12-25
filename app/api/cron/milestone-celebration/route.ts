import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db/prisma';
import { sendCertCelebrationEmail } from '@/lib/email';
import { logCronRun } from '@/lib/admin/logCronRun';
import { getProgramBySlug, getProgramDisplayTitle } from '@/lib/content/programs';
import { canonicalizeProgramSlug, programSlugsEquivalent } from '@/lib/content/programSlug';
import { loadValidatedProgramCourses } from '@/lib/coursera/programCourseList';
import { withCronLogging } from '@/lib/cron/withCronLogging';
import { setCronRecordsProcessed } from '@/lib/cron/cronExecution';
import { awardPoints } from '@/lib/member/points';
import { settlePendingReferralRewards } from '@/lib/member/referrals';
import { TESTIMONIALS } from '@/content/testimonials';

import { createBulkEmailCronPacer } from '@/lib/email/pacing';
import { persistEvent } from '@/lib/events/track';
import { MILESTONE_CELEBRATION_PAGE_SIZE } from '@/lib/cron/milestoneCelebration';

export const maxDuration = 300;
/**
 * GET /api/cron/milestone-celebration
 *
 * Sprint R3 (PLAN-2026-Q3.md) — redesigned certification celebration.
 * Subject leads with cert name + earned date (per the open-rate hypothesis,
 * 35% -> 55%). Body points the member at the AI interview practice tool,
 * surfaces the +25 point bump, and pulls a random peer testimonial when one
 * matches the member's program.
 *
   * Population: `CourseProgress` rows completed within the window — gated on
   * full completion of every validated syllabus course in the program (child
   * courses are celebrated individually via `sendCourseCompletedEmail` +
   * `'course_completed'` points in `lib/member/courseCompletion.ts`).
   *
   * Pagination: every in-window row is scanned. `completedAt` is first stamped
   * on the COMPLETED transition (`syncUserFromB4B` uses `new Date()`), so a
   * Coursera backfill can put hundreds of historical finishes into this
   * one-day window. A lone `take: 100` would never retry the overflow: the
   * next run's `yesterday` midnight has already moved past those rows, and
   * `certification_earned` is only awarded here.
   *
   * Idempotency: `awardPoints` is idempotent per (userId, event, entityId), and
   * `entityId` here is `canonicalProgramSlug` — so a learner receives the
   * full-program certificate celebration at most once per completed program.
   * The email is only sent when points were freshly awarded this run, and
   * never to a member who turned off "Updates from WorkforceAP".
   *
   * Vercel cron: 0 11 * * * (daily 11AM UTC). Secured by CRON_SECRET.
   */
async function handle(_req: NextRequest) {
  const emailPacer = createBulkEmailCronPacer({ maxDurationSeconds: maxDuration });
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(0, 0, 0, 0);

  let sent = 0;
  let pointsAwardedCount = 0;
  let scanned = 0;
  const seenUserPrograms = new Set<string>();
  // One syllabus lookup per (org, program, curriculum) per run.
  const requiredSlugsBySyllabus = new Map<string, string[]>();

  for (let skip = 0; ; skip += MILESTONE_CELEBRATION_PAGE_SIZE) {
    const completions = await prisma.courseProgress.findMany({
      where: {
        status: 'COMPLETED',
        completedAt: { gte: yesterday },
        user: { deletedAt: null },
      },
      orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        userId: true,
        programSlug: true,
        courseSlug: true,
        completedAt: true,
        user: {
          select: {
            email: true,
            fullName: true,
            organizationId: true,
            notificationsUpdates: true,
            courseEnrollments: { select: { programSlug: true, curriculumVersion: true } },
          },
        },
      },
      take: MILESTONE_CELEBRATION_PAGE_SIZE,
      skip,
    });
    scanned += completions.length;

    for (const completion of completions) {
      try {
      if (!completion.user?.email) continue;

      const program = getProgramBySlug(completion.programSlug);
      const canonicalProgramSlug = program?.slug ?? canonicalizeProgramSlug(completion.programSlug);
      const dedupeKey = `${completion.userId}\0${canonicalProgramSlug}`;
      if (seenUserPrograms.has(dedupeKey)) continue;
      seenUserPrograms.add(dedupeKey);

      if (!program) continue;

      const curriculumVersion =
        completion.user.courseEnrollments?.find((e) =>
          programSlugsEquivalent(e.programSlug, canonicalProgramSlug),
        )?.curriculumVersion ?? 'legacy-v1';

      const syllabusKey = `${completion.user.organizationId}\0${canonicalProgramSlug}\0${curriculumVersion}`;
      let requiredSlugs = requiredSlugsBySyllabus.get(syllabusKey);
      if (!requiredSlugs) {
        const validated = await loadValidatedProgramCourses({
          organizationId: completion.user.organizationId,
          programSlug: canonicalProgramSlug,
          checkB4BContents: false,
          curriculumVersion,
        });
        const syllabusCourses = validated.courses.length > 0 ? validated.courses : (program.courses ?? []);
        requiredSlugs = syllabusCourses.map((c) => c.slug).filter(Boolean);
        requiredSlugsBySyllabus.set(syllabusKey, requiredSlugs);
      }
      if (requiredSlugs.length === 0) continue;

      const completedRows = await prisma.courseProgress.findMany({
        where: { userId: completion.userId, status: 'COMPLETED' },
        select: { programSlug: true, courseSlug: true },
      });
      const completedSlugs = new Set(
        completedRows
          .filter((row) => programSlugsEquivalent(row.programSlug, canonicalProgramSlug))
          .map((row) => row.courseSlug),
      );
      if (!requiredSlugs.every((slug) => completedSlugs.has(slug))) continue;

      const programName = getProgramDisplayTitle(program);

      // +25 point bump for full-program cert celebration. Keying on
      // canonicalProgramSlug makes this idempotent per (member, program).
      const pointsResult = await awardPoints(
        completion.userId,
        'certification_earned',
        canonicalProgramSlug,
        25,
        { note: `Program certificate celebration: ${programName}` },
      ).catch(() => ({ awarded: false, points: 0 }));
      if (pointsResult.awarded) pointsAwardedCount++;

      // Skip the email when points weren't freshly awarded: either this
      // program certificate was already celebrated on a prior run, or the
      // award itself failed — either way, don't resend.
      if (!pointsResult.awarded) continue;
      if (completion.user.notificationsUpdates === false) continue;

      // Only include real, consented testimonials in member-facing email.
      // Static testimonials are kept empty until real, consented quotes are
      // gathered and reviewed. No fabricated social proof is sent.
      const launchSafeTestimonials = TESTIMONIALS.filter((t) => !t.id.startsWith('placeholder-'));
      const programMatch = launchSafeTestimonials.find(
        (t) => t.program && t.program.toLowerCase().includes(canonicalProgramSlug.toLowerCase()),
      );
      const testimonial =
        programMatch ?? (launchSafeTestimonials[Math.floor(Math.random() * launchSafeTestimonials.length)] ?? null);

      const delivery = await emailPacer.run(() => sendCertCelebrationEmail({
        to: completion.user.email,
        fullName: completion.user.fullName ?? completion.user.email,
        certName: programName,
        earnedAt: completion.completedAt ?? new Date(),
        pointsAwarded: 25,
        testimonial: testimonial
          ? { quote: testimonial.quote, name: testimonial.name, role: testimonial.role }
          : null,
      }));
      if (!delivery.ok) continue;
      sent++;

      await persistEvent({
        userId: completion.userId,
        eventName: 'certification_celebration_sent',
        entityType: 'program',
        entityId: canonicalProgramSlug,
        metadata: {
          programSlug: canonicalProgramSlug,
          programName,
          triggerCourseSlug: completion.courseSlug,
          totalCourses: requiredSlugs.length,
          pointsAwarded: 25,
        },
      }, prisma)
        .catch(() => { /* non-fatal — audit trail only, not used for idempotency */ });
    } catch {
      /* non-fatal */
    }
    }

    if (completions.length < MILESTONE_CELEBRATION_PAGE_SIZE) break;
  }

  // Referral settlement (WAP-32): pay pending member referrals whose referee
  // was enrolled by a path that never saw the cookie (admin program assignment,
  // invite accept, Coursera sync). Same idempotent points machinery as above.
  let referralSettlement: Awaited<ReturnType<typeof settlePendingReferralRewards>> | { error: string };
  try {
    referralSettlement = await settlePendingReferralRewards();
  } catch (error) {
    referralSettlement = { error: error instanceof Error ? error.message : 'settlement failed' };
    console.error('[milestone-celebration] referral settlement failed:', error);
  }

  const runResult = { sent, total: scanned, pointsAwardedCount, referralSettlement, emailPacing: emailPacer.summary() };
  await setCronRecordsProcessed(sent);
  await logCronRun('cron_milestone_celebration', runResult);
  return NextResponse.json(runResult);
}

export const GET = withCronLogging('cron_milestone_celebration', handle);
export const POST = withCronLogging('cron_milestone_celebration', handle);
