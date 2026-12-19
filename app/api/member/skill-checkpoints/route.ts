import { NextRequest, NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/server';
import { ensureUserInDb } from '@/lib/auth/ensureUser';
import { trackEvent } from '@/lib/events/track';
import { captureApiError } from '@/lib/observability/captureApiError';
import { getCheckpointById } from '@/lib/content/checkpoints';
import { prisma } from '@/lib/db/prisma';
import { crossTenantOK } from '@/lib/tenant/withTenantScope';
import { getProgramBySlug } from '@/lib/content/programs';
import { programSlugsEquivalent } from '@/lib/content/programSlug';
import { getProgramCoursesForCurriculumVersion } from '@/lib/member/curriculumAssignment';
import { resolveSkillMissionAssignment } from '@/lib/member/skillMissionCurriculum';
import { isSkillMissionCourseUnlocked } from '@/lib/member/skillMissionCompletion';
import { normalizeCourseName } from '@/lib/member/missionCourseUnlock';
import { normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';
import { z } from 'zod';

import { withApiGuc } from '@/lib/db/withRequestGuc';

const bodySchema = z.object({
  checkpointId: z.string().min(1),
  programSlug: z.string().min(1),
  courseSlug: z.string().min(1),
  passed: z.boolean(),
});

async function _POST(request: NextRequest) {
  try {
    const user = await getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message ?? 'Validation failed' }, { status: 400 });
    }

    const { checkpointId, programSlug, courseSlug, passed } = parsed.data;

    const checkpoint = getCheckpointById(checkpointId);
    if (!checkpoint) {
      return NextResponse.json({ error: 'Checkpoint not found' }, { status: 400 });
    }
    if (!programSlugsEquivalent(checkpoint.programSlug, programSlug)) {
      return NextResponse.json({ error: 'Checkpoint does not belong to this program' }, { status: 403 });
    }

    // Own-user PK lookup scoped to authenticated user.id.
    const dbUser = await crossTenantOK(() => prisma.$transaction((tx) => tx.user.findUnique({
      where: { id: user.id },
      select: {
        enrolledProgram: true,
        courseEnrollments: {
          select: { programSlug: true, curriculumVersion: true, isPrimary: true },
          orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
        },
      },
    })));
    const assignment = resolveSkillMissionAssignment({
      enrolledProgram: dbUser?.enrolledProgram,
      enrollments: dbUser?.courseEnrollments ?? [],
      requestedProgramSlug: checkpoint.programSlug,
    });
    if (!assignment) {
      return NextResponse.json(
        { error: 'You must be enrolled in this program to record checkpoints.' },
        { status: 403 },
      );
    }

    const program = getProgramBySlug(assignment.programSlug);
    const assignedCourses = program
      ? getProgramCoursesForCurriculumVersion(program, assignment.curriculumVersion)
      : [];
    // Resolve strictly from the trusted checkpoint catalog entry — never widen
    // completion checks using caller-supplied `courseSlug`.
    const matchedCourse = assignedCourses.find(
      (c) =>
        c.slug === checkpoint.courseSlug
        || normalizeCourseName(c.name) === normalizeCourseName(checkpoint.courseSlug),
    );
    const allowedCourseSlugs = new Set<string>([
      checkpoint.courseSlug,
      ...(matchedCourse ? [matchedCourse.slug] : []),
    ]);
    if (!allowedCourseSlugs.has(courseSlug)) {
      return NextResponse.json({ error: 'Checkpoint does not belong to this course' }, { status: 403 });
    }
    const unlockSlugs = Array.from(allowedCourseSlugs);
    const unlockCourseraCourseIds = matchedCourse?.courseraCourseId
      ? [normalizeCourseraCourseId(matchedCourse.courseraCourseId)].filter(Boolean)
      : [];
    const unlocked = await isSkillMissionCourseUnlocked({
      userId: user.id,
      programSlug: assignment.programSlug,
      resolvedMission: { unlockSlugs, unlockCourseraCourseIds },
      userEmail: user.email ?? null,
      allowB4BFallback: true,
      b4bTimeoutMs: 800,
    });
    if (!unlocked) {
      return NextResponse.json(
        { error: 'You must complete this course before recording its checkpoint.' },
        { status: 403 },
      );
    }

    try {
      await ensureUserInDb(user);
      await trackEvent({
        userId: user.id,
        eventName: 'skill_checkpoint_completed',
        entityType: 'skill_checkpoint',
        entityId: checkpointId,
        metadata: {
          programSlug: assignment.programSlug,
          courseSlug: matchedCourse?.slug ?? checkpoint.courseSlug,
          passed,
          demonstratedSkill: checkpoint.demonstratedSkill,
        },
        sourcePage: '/dashboard/ai-tools/skill-checkpoints',
      });

      return NextResponse.json({ ok: true });
    } catch (err) {
      captureApiError(err, { route: 'member/skill-checkpoints POST' });
      return NextResponse.json({ error: 'Failed to record checkpoint' }, { status: 500 });
    }
  } catch (error) {
    console.error('/member/skill-checkpoints:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
export const POST = withApiGuc(_POST);
