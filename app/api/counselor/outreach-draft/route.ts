import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getUser } from '@/lib/auth/server';
import { isAdmin, isCounselor } from '@/lib/auth/roles';
import { withApiGuc } from '@/lib/db/withRequestGuc';
import { withTenantScope } from '@/lib/tenant/withTenantScope';
import { getSubjectOrganizationId } from '@/lib/tenant/organization';
import { assertStaffCanAccessMemberRecord } from '@/lib/counselor/staffMemberAccess';
import { checkAIToolRateLimit } from '@/lib/rate-limit';
import { auditLog } from '@/lib/audit';
import { classifyMemberTrueInactivity } from '@/lib/member/trueInactivityClassifier';
import { loadMemberProgramTrainingView } from '@/lib/member/memberProgramTrainingView';
import { resolveSafeCounselorAttribution } from '@/lib/counselor/safeAttribution';
import { loadSkillMissionSummary } from '@/lib/member/skillMissions';
import { resolveSkillMissionAssignment } from '@/lib/member/skillMissionCurriculum';
import { getProgramBySlug } from '@/lib/content/programs';
import { programDisplayTitle } from '@/lib/content/programTitle';
import { programSlugsEquivalent } from '@/lib/content/programSlug';
import { normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';
import { draftCounselorOutreach } from '@/lib/ai/outreachDrafter';

const bodySchema = z.object({
  memberId: z.string().min(1).max(128),
  mode: z.enum(['auto', 'momentum', 'stuck_check_in', 'interview_ready', 'sync_check']).optional().default('auto'),
  channel: z.enum(['email', 'message']).optional().default('message'),
});

/**
 * POST /api/counselor/outreach-draft
 *
 * AI Counselor Co-Pilot Outreach Drafter. Fuses verified activity, Coursera
 * progress, Skill Missions, WAPAT, and interview-readiness into an editable
 * draft. NEVER sends emails or member messages; never exposes WIOA barriers.
 */
export const POST = withApiGuc(async (request: NextRequest) => {
  try {
    const user = await getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!(await isCounselor(user.id)) && !(await isAdmin(user.id))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { success: withinLimit } = await checkAIToolRateLimit(user.id);
    if (!withinLimit) {
      return NextResponse.json(
        { error: 'Rate limit exceeded. Please try again in a few minutes.' },
        { status: 429 },
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const parsed = bodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.errors[0]?.message ?? 'Invalid request body' },
        { status: 400 },
      );
    }

    const { memberId, mode, channel } = parsed.data;
    const orgId = await getSubjectOrganizationId(memberId).catch(() => null);
    if (!orgId) return NextResponse.json({ error: 'Member not found' }, { status: 404 });

    if (!(await assertStaffCanAccessMemberRecord(user.id, memberId))) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }

    const member = await withTenantScope(orgId, (db) =>
      db.user.findFirst({
        where: { id: memberId, deletedAt: null },
        select: {
          id: true,
          fullName: true,
          email: true,
          enrolledProgram: true,
          assessmentScorePct: true,
          interviewEligible: true,
          interviewRequestedAt: true,
          interviewCompletedAt: true,
          courseEnrollments: {
            select: { programSlug: true, curriculumVersion: true, isPrimary: true },
            orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
          },
          courseProgress: {
            select: { programSlug: true, courseSlug: true, courseId: true, status: true, lastActivityAt: true },
            orderBy: { lastActivityAt: 'desc' },
            take: 30,
          },
          courseraCourseProgress: {
            where: { isCompleted: true, isRemovedFromProgram: false },
            select: { programSlug: true, courseraCourseId: true, courseraCourseSlug: true },
            take: 50,
          },
        },
      }),
    );
    if (!member) return NextResponse.json({ error: 'Member not found' }, { status: 404 });

    const missionAssignment = resolveSkillMissionAssignment({
      enrolledProgram: member.enrolledProgram,
      enrollments: member.courseEnrollments,
    });
    const activeProgramSlug = missionAssignment?.programSlug ?? member.enrolledProgram ?? null;

    const [classification, trainingView, attribution] = await Promise.all([
      classifyMemberTrueInactivity(memberId),
      activeProgramSlug
        ? loadMemberProgramTrainingView({ userId: memberId, programSlug: activeProgramSlug }).catch(() => null)
        : Promise.resolve(null),
      resolveSafeCounselorAttribution(memberId, {
        explicitActorUserId: user.id,
      }),
    ]);

    let skillMissionsPassed = 0;
    let skillMissionsReady = 0;
    if (missionAssignment) {
      const completedCourseSlugs = Array.from(new Set([
        ...member.courseProgress
          .filter((r) => r.status === 'COMPLETED' && programSlugsEquivalent(r.programSlug, missionAssignment.programSlug))
          .map((r) => r.courseSlug),
        ...member.courseraCourseProgress
          .filter((r) => programSlugsEquivalent(r.programSlug, missionAssignment.programSlug) && r.courseraCourseSlug)
          .map((r) => r.courseraCourseSlug!),
      ]));
      const completedCourseraCourseIds = Array.from(new Set([
        ...member.courseProgress
          .filter((r) => r.status === 'COMPLETED' && programSlugsEquivalent(r.programSlug, missionAssignment.programSlug) && r.courseId)
          .map((r) => normalizeCourseraCourseId(r.courseId)),
        ...member.courseraCourseProgress
          .filter((r) => programSlugsEquivalent(r.programSlug, missionAssignment.programSlug))
          .map((r) => normalizeCourseraCourseId(r.courseraCourseId)),
      ].filter(Boolean)));
      const summary = await loadSkillMissionSummary({
        userId: memberId,
        programSlug: missionAssignment.programSlug,
        curriculumVersion: missionAssignment.curriculumVersion,
        completedCourseSlugs,
        completedCourseraCourseIds,
      }).catch(() => null);
      if (summary) {
        skillMissionsPassed = summary.passedCount;
        skillMissionsReady = summary.readyCount;
      }
    }

    const program = activeProgramSlug ? getProgramBySlug(activeProgramSlug) : null;
    const lastCourseRow = member.courseProgress.find((r) => r.lastActivityAt) ?? member.courseProgress[0] ?? null;
    const lastCourseTitle = lastCourseRow
      ? (program?.courses?.find((c) => c.slug === lastCourseRow.courseSlug)?.name ??
        lastCourseRow.courseSlug.replace(/-/g, ' '))
      : null;

    const firstName = member.fullName?.trim().split(/\s+/)[0] || 'there';
    const draft = await draftCounselorOutreach(
      {
        memberFirstName: firstName,
        programTitle: activeProgramSlug ? programDisplayTitle(activeProgramSlug) : null,
        verdict: classification.verdict,
        daysSinceAnyActivity: Number.isFinite(classification.daysSinceAnyActivity)
          ? classification.daysSinceAnyActivity
          : 0,
        activeSources: classification.activeSources,
        completedCourses: trainingView?.completedCount ?? 0,
        totalCourses: trainingView?.totalCourses ?? program?.courses?.length ?? 0,
        percentComplete: trainingView?.progressPercentDisplay ?? null,
        lastCourseTitle,
        skillMissionsPassed,
        skillMissionsReady,
        wapatScorePct:
          typeof member.assessmentScorePct === 'number' && Number.isFinite(member.assessmentScorePct)
            ? member.assessmentScorePct
            : null,
        interviewEligible: member.interviewEligible === true,
        interviewRequested: Boolean(member.interviewRequestedAt),
        interviewCompleted: Boolean(member.interviewCompletedAt),
        attributionName: attribution.displayName,
        attributionIsTeam: !attribution.isNamed,
        channel,
      },
      mode,
    );

    auditLog({
      actorUserId: user.id,
      action: 'counselor.outreach_draft_generated',
      targetType: 'User',
      targetId: memberId,
      metadata: {
        recommendedMode: draft.recommendedMode,
        channel,
        verdict: classification.verdict,
        generatedBy: draft.generatedBy,
      },
    }).catch(() => {});

    return NextResponse.json({
      ok: true,
      draft: {
        subject: draft.subject,
        body: draft.body,
        recommendedMode: draft.recommendedMode,
        evidenceUsed: draft.evidenceUsed,
        ...(draft.counselorOnlyNote ? { counselorOnlyNote: draft.counselorOnlyNote } : {}),
      },
      attribution: {
        displayName: attribution.displayName,
        isTeam: !attribution.isNamed,
      },
      generatedBy: draft.generatedBy,
    });
  } catch (err) {
    console.error('[counselor/outreach-draft] error:', err instanceof Error ? err.message : err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});
