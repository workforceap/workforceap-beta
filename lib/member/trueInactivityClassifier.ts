import { prisma } from '@/lib/db/prisma';
import { crossTenantOK } from '@/lib/tenant/withTenantScope';
import { DISCOVERED_COURSERA_PROGRAMS } from '@/lib/content/courseraDiscoveredCatalog';
import {
  fetchLearnerProgressFromB4B,
  getLearnerProgressLastActivity,
} from '@/lib/coursera/learnerProgress';
import { resolveTrainingProgressAssignment } from '@/lib/member/trainingProgress';
import { loadMemberProgramTrainingView } from '@/lib/member/memberProgramTrainingView';
import { COURSERA_SYNC_STALE_HOURS } from '@/lib/admin/diagnoseMemberCourseraVerdict';
import { SYSTEM_ONLY_MEMBER_EVENT_NAMES } from '@/lib/member/systemMemberEvents';

export { SYSTEM_ONLY_MEMBER_EVENT_NAMES };

export const INACTIVITY_ACTIVE_DAYS = 7;
export const INACTIVITY_STALL_DAYS = 14;
const DAY_MS = 86_400_000;

export type InactivityVerdict = 'making_progress' | 'sync_unverified' | 'true_inactivity';

export type ActivitySignalSnapshot = {
  lastLoginAt: Date | null;
  lastMemberEventAt: Date | null;
  lastSkillMissionEventAt: Date | null;
  lastAiToolAt: Date | null;
  lastAssessmentAt: Date | null;
  lastInterviewSignalAt: Date | null;
  lastTrainingCourseWorkAt: Date | null;
  lastStudyPlanAt: Date | null;
  lastJobApplicationAt: Date | null;
  lastMemberMessageAt: Date | null;
  lastCourseProgressAt: Date | null;
  lastCourseraCourseProgressAt: Date | null;
  lastCourseraBadgeProgressAt: Date | null;
  lastB4BActivityAt: Date | null;
  lastXapiEventAt: Date | null;
  // Sync health / verification facts
  hasProgramEnrollment: boolean;
  courseraEnrollmentApproved: boolean | null;
  b4bCoverage: 'complete' | 'capped' | 'unavailable' | 'skipped';
  orgLastB4BSyncAt: Date | null;
  hasSyncedCourseraRows: boolean;
  hasUnresolvedXapiEvents: boolean;
  allCoursesComplete: boolean;
  hasAnyCourseProgress: boolean;
};

export type TrueInactivityClassification = {
  verdict: InactivityVerdict;
  lastActivityAt: Date | null;
  daysSinceAnyActivity: number;
  activeSources: string[];
  reasons: string[];
};

function validDate(value: Date | null | undefined): Date | null {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) return null;
  return value;
}

function daysAgoFrom(date: Date | null, now: Date): number {
  if (!date) return Number.POSITIVE_INFINITY;
  return Math.max(0, Math.floor((now.getTime() - date.getTime()) / DAY_MS));
}

function latestOf(entries: Array<[string, Date | null | undefined]>): {
  lastActivityAt: Date | null;
  sources: Array<{ name: string; at: Date }>;
} {
  let latest: Date | null = null;
  const sources: Array<{ name: string; at: Date }> = [];
  for (const [name, raw] of entries) {
    const d = validDate(raw);
    if (!d) continue;
    sources.push({ name, at: d });
    if (!latest || d.getTime() > latest.getTime()) latest = d;
  }
  return { lastActivityAt: latest, sources };
}

/**
 * Pure multi-signal inactivity classifier.
 *
 * Guarantees:
 *  - Any recent learner activity (within `activeWindowDays`, default 7d) across
 *    portal, Skill Missions, AI tools, assessments, interview signals,
 *    messages, job applications, CourseProgress, Coursera B4B, Coursera raw
 *    tables, or xAPI returns `making_progress`.
 *  - When no recent activity is found, if Coursera sync cannot be verified for
 *    an enrolled learner (B4B unavailable, org sync stale >12h, zero synced
 *    Coursera rows on an enrolled seat, or unresolved/errored xAPI events),
 *    returns `sync_unverified` — NEVER `true_inactivity`.
 *  - Returns `true_inactivity` only when sync is verified (or learner has no
 *    Coursera enrollment) AND all learner-side signals are idle for at least
 *    `stallWindowDays` (default 14d).
 */
export function evaluateTrueInactivity(
  snapshot: ActivitySignalSnapshot,
  opts: { now?: Date; activeWindowDays?: number; stallWindowDays?: number } = {},
): TrueInactivityClassification {
  const now = opts.now ?? new Date();
  const activeWindowDays = opts.activeWindowDays ?? INACTIVITY_ACTIVE_DAYS;
  const stallWindowDays = opts.stallWindowDays ?? INACTIVITY_STALL_DAYS;

  const { lastActivityAt, sources } = latestOf([
    ['portal_login', snapshot.lastLoginAt],
    ['member_event', snapshot.lastMemberEventAt],
    ['skill_mission', snapshot.lastSkillMissionEventAt],
    ['ai_tool', snapshot.lastAiToolAt],
    ['assessment', snapshot.lastAssessmentAt],
    ['interview', snapshot.lastInterviewSignalAt],
    ['course_work', snapshot.lastTrainingCourseWorkAt],
    ['study_plan', snapshot.lastStudyPlanAt],
    ['job_application', snapshot.lastJobApplicationAt],
    ['member_message', snapshot.lastMemberMessageAt],
    ['course_progress', snapshot.lastCourseProgressAt],
    ['coursera_course_progress', snapshot.lastCourseraCourseProgressAt],
    ['coursera_badge_progress', snapshot.lastCourseraBadgeProgressAt],
    ['coursera_b4b', snapshot.lastB4BActivityAt],
    ['coursera_xapi', snapshot.lastXapiEventAt],
  ]);

  const daysSinceAnyActivity = daysAgoFrom(lastActivityAt, now);
  const recentSources = sources
    .filter((s) => daysAgoFrom(s.at, now) < activeWindowDays)
    .sort((a, b) => b.at.getTime() - a.at.getTime())
    .map((s) => s.name);

  if (recentSources.length > 0) {
    return {
      verdict: 'making_progress',
      lastActivityAt,
      daysSinceAnyActivity,
      activeSources: recentSources,
      reasons: [`Active ${daysSinceAnyActivity}d ago via ${recentSources.slice(0, 3).join(', ')}`],
    };
  }

  // Completed-program learners who aren't active in the portal recently are not
  // stalled in training; keep them out of stall accusations unless job-search
  // follow-up is explicitly handled elsewhere.
  if (snapshot.allCoursesComplete) {
    return {
      verdict: 'making_progress',
      lastActivityAt,
      daysSinceAnyActivity,
      activeSources: [],
      reasons: ['All enrolled program courses are complete'],
    };
  }

  // Verify sync before ever calling an enrolled learner inactive.
  if (snapshot.hasProgramEnrollment) {
    const syncReasons: string[] = [];
    if (snapshot.b4bCoverage === 'unavailable') {
      syncReasons.push('Coursera B4B progress check was unavailable');
    }
    const staleMs = COURSERA_SYNC_STALE_HOURS * 60 * 60 * 1000;
    const orgSyncValid = validDate(snapshot.orgLastB4BSyncAt);
    if (orgSyncValid && now.getTime() - orgSyncValid.getTime() > staleMs) {
      syncReasons.push(`Organization Coursera B4B sync is older than ${COURSERA_SYNC_STALE_HOURS}h`);
    } else if (!orgSyncValid && snapshot.b4bCoverage !== 'complete') {
      syncReasons.push('No verified Coursera B4B sync recorded for organization');
    }
    if (snapshot.hasUnresolvedXapiEvents) {
      syncReasons.push('Unresolved or unmapped Coursera xAPI events exist for this learner');
    }
    if (
      !snapshot.hasSyncedCourseraRows &&
      !snapshot.hasAnyCourseProgress &&
      snapshot.b4bCoverage !== 'complete'
    ) {
      syncReasons.push('No synced Coursera progress rows exist yet for this enrolled learner');
    }
    if (syncReasons.length > 0) {
      return {
        verdict: 'sync_unverified',
        lastActivityAt,
        daysSinceAnyActivity,
        activeSources: [],
        reasons: syncReasons,
      };
    }
  }

  // Between activeWindowDays (7) and stallWindowDays (14): not stalled yet.
  if (Number.isFinite(daysSinceAnyActivity) && daysSinceAnyActivity < stallWindowDays) {
    return {
      verdict: 'making_progress',
      lastActivityAt,
      daysSinceAnyActivity,
      activeSources: [],
      reasons: [`Last activity ${daysSinceAnyActivity}d ago (within ${stallWindowDays}d stall window)`],
    };
  }

  // Never accused before any verified timestamp exists if enrolled without approved seat.
  if (snapshot.hasProgramEnrollment && snapshot.courseraEnrollmentApproved === false && !snapshot.hasAnyCourseProgress && !snapshot.hasSyncedCourseraRows) {
    return {
      verdict: 'sync_unverified',
      lastActivityAt,
      daysSinceAnyActivity,
      activeSources: [],
      reasons: ['Coursera seat is awaiting enrollment approval'],
    };
  }

  const label = Number.isFinite(daysSinceAnyActivity)
    ? `No verified portal or Coursera activity for ${daysSinceAnyActivity} days`
    : 'No verified learner activity recorded across portal or Coursera';

  return {
    verdict: 'true_inactivity',
    lastActivityAt,
    daysSinceAnyActivity: Number.isFinite(daysSinceAnyActivity) ? daysSinceAnyActivity : 999,
    activeSources: [],
    reasons: [label],
  };
}

let xapiTablePresentCache: boolean | null = null;

async function isXapiEventsTablePresent(): Promise<boolean> {
  if (xapiTablePresentCache !== null) return xapiTablePresentCache;
  try {
    const rows = await prisma.$queryRaw<Array<{ present: boolean }>>`
      SELECT to_regclass('public.coursera_xapi_events') IS NOT NULL AS present
    `;
    xapiTablePresentCache = rows[0]?.present === true;
  } catch {
    xapiTablePresentCache = false;
  }
  return xapiTablePresentCache;
}

/**
 * Load all portal, Skill Mission, AI tool, assessment, interview, message,
 * CourseProgress, Coursera B4B, Coursera raw progress, and xAPI facts for one
 * learner and classify them with {@link evaluateTrueInactivity}.
 *
 * Fail-safe: any external B4B failure sets `b4bCoverage: 'unavailable'` so an
 * API outage degrades to `sync_unverified`, never a false stall accusation.
 */
export async function classifyMemberTrueInactivity(
  userId: string,
  opts: { now?: Date; activeWindowDays?: number; stallWindowDays?: number; skipB4B?: boolean } = {},
): Promise<TrueInactivityClassification> {
  const user = await crossTenantOK(() => prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      organizationId: true,
      enrolledProgram: true,
      courseraEnrollmentApproved: true,
      lastLoginAt: true,
      assessmentCompletedAt: true,
      interviewRequestedAt: true,
      interviewCompletedAt: true,
      courseEnrollments: {
        orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
        select: { programSlug: true, curriculumVersion: true, isPrimary: true },
      },
    },
  }));

  if (!user) {
    return {
      verdict: 'sync_unverified',
      lastActivityAt: null,
      daysSinceAnyActivity: 999,
      activeSources: [],
      reasons: ['Member record not found'],
    };
  }

  const assignment = resolveTrainingProgressAssignment(
    user.enrolledProgram,
    user.courseEnrollments,
  );
  const activeProgramSlug = assignment.programSlug;
  const normalizedEmail = user.email?.trim().toLowerCase() || null;

  const [
    latestMemberEvent,
    latestSkillMissionEvent,
    latestAiTool,
    latestCourseWork,
    latestStudyPlan,
    latestJobApp,
    latestMemberMessage,
    identityMappings,
    orgSyncRow,
  ] = await Promise.all([
    prisma.memberEvent.findFirst({
      where: {
        userId,
        eventName: { notIn: [...SYSTEM_ONLY_MEMBER_EVENT_NAMES] },
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }).catch(() => null),
    prisma.memberEvent.findFirst({
      where: {
        userId,
        entityType: 'skill_checkpoint',
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }).catch(() => null),
    prisma.aIToolResult.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }).catch(() => null),
    prisma.trainingCourseWork.findFirst({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      select: { updatedAt: true },
    }).catch(() => null),
    prisma.trainingStudyPlan.findFirst({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      select: { updatedAt: true },
    }).catch(() => null),
    prisma.jobApplication.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }).catch(() => null),
    prisma.message.findFirst({
      where: { thread: { memberId: userId }, authorId: userId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }).catch(() => null),
    prisma.courseraIdentityMapping.findMany({
      where: { userId },
      select: { courseraEmail: true },
      take: 20,
    }).catch(() => [] as Array<{ courseraEmail: string | null }>),
    prisma.courseraCourseProgress.findFirst({
      where: { organizationId: user.organizationId, source: 'b4b_sync' },
      orderBy: { lastSyncedAt: 'desc' },
      select: { lastSyncedAt: true },
    }).catch(() => null),
  ]);

  const emailCandidates = Array.from(
    new Set(
      [
        normalizedEmail,
        ...identityMappings.map((m) => m.courseraEmail?.trim().toLowerCase() ?? null),
      ].filter((e): e is string => Boolean(e)),
    ),
  );

  const rawProgressOr = [
    { userId },
    ...(emailCandidates.length > 0
      ? [{ organizationId: user.organizationId, externalEmail: { in: emailCandidates } }]
      : []),
  ];

  const [courseProgressRows, courseraCourseRow, courseraBadgeRow] = await Promise.all([
    prisma.courseProgress.findMany({
      where: { userId },
      select: { lastActivityAt: true, completedAt: true, lastUpdatedAt: true },
      take: 200,
    }).catch(() => []),
    prisma.courseraCourseProgress.findFirst({
      where: { OR: rawProgressOr },
      orderBy: [{ lastActivityTime: { sort: 'desc', nulls: 'last' } }, { completionTime: { sort: 'desc', nulls: 'last' } }],
      select: { lastActivityTime: true, completionTime: true },
    }).catch(() => null),
    prisma.courseraBadgeProgress.findFirst({
      where: { OR: rawProgressOr },
      orderBy: [{ lastActivityTime: { sort: 'desc', nulls: 'last' } }, { badgeCompletionTime: { sort: 'desc', nulls: 'last' } }],
      select: { lastActivityTime: true, badgeCompletionTime: true },
    }).catch(() => null),
  ]);

  let lastCourseProgressAt: Date | null = null;
  for (const row of courseProgressRows) {
    const candidate = latestOf([
      ['lastActivityAt', row.lastActivityAt],
      ['completedAt', row.completedAt],
    ]).lastActivityAt;
    if (candidate && (!lastCourseProgressAt || candidate > lastCourseProgressAt)) {
      lastCourseProgressAt = candidate;
    }
  }

  let lastB4BActivityAt: Date | null = null;
  let b4bCoverage: ActivitySignalSnapshot['b4bCoverage'] = 'skipped';
  let allCoursesComplete = false;
  if (activeProgramSlug) {
    const courseraProgramId =
      DISCOVERED_COURSERA_PROGRAMS[activeProgramSlug]?.courseraProgramId;
    if (!opts.skipB4B && normalizedEmail) {
      try {
        const b4bProgress = await fetchLearnerProgressFromB4B(normalizedEmail, {
          programId: courseraProgramId,
        });
        b4bCoverage = b4bProgress.coverage ?? 'unavailable';
        lastB4BActivityAt = getLearnerProgressLastActivity(b4bProgress);
        const trainingView = await loadMemberProgramTrainingView({
          userId,
          programSlug: activeProgramSlug,
          b4bProgress,
        }).catch(() => null);
        if (trainingView) {
          allCoursesComplete = trainingView.allCoursesComplete;
          if (
            trainingView.lastTrainingActivityAt &&
            (!lastB4BActivityAt || trainingView.lastTrainingActivityAt > lastB4BActivityAt)
          ) {
            lastCourseProgressAt = lastCourseProgressAt && lastCourseProgressAt > trainingView.lastTrainingActivityAt
              ? lastCourseProgressAt
              : trainingView.lastTrainingActivityAt;
          }
        }
      } catch {
        b4bCoverage = 'unavailable';
      }
    } else {
      b4bCoverage = 'unavailable';
    }
  }

  let lastXapiEventAt: Date | null = null;
  let hasUnresolvedXapiEvents = false;
  if (await isXapiEventsTablePresent()) {
    try {
      const emailList = emailCandidates.length > 0 ? emailCandidates : [''];
      const xapiRows = await prisma.$queryRaw<
        Array<{ latest_received: Date | null; unresolved_count: bigint | number }>
      >`
        SELECT
          MAX(received_at) AS latest_received,
          SUM(CASE WHEN completion_status IN ('unresolved_course', 'ignored') OR error IS NOT NULL THEN 1 ELSE 0 END) AS unresolved_count
        FROM coursera_xapi_events
        WHERE organization_id = ${user.organizationId}
          AND (matched_user_id = ${userId} OR LOWER(actor_email) = ANY(${emailList}::text[]))
      `;
      if (xapiRows[0]) {
        lastXapiEventAt = xapiRows[0].latest_received ?? null;
        hasUnresolvedXapiEvents = Number(xapiRows[0].unresolved_count ?? 0) > 0;
      }
    } catch {
      // Fail-safe: leave xAPI facts null; do not crash classification.
    }
  }

  const lastInterviewSignalAt = latestOf([
    ['requested', user.interviewRequestedAt],
    ['completed', user.interviewCompletedAt],
  ]).lastActivityAt;
  const lastCourseraCourseProgressAt = latestOf([
    ['lastActivityTime', courseraCourseRow?.lastActivityTime],
    ['completionTime', courseraCourseRow?.completionTime],
  ]).lastActivityAt;
  const lastCourseraBadgeProgressAt = latestOf([
    ['lastActivityTime', courseraBadgeRow?.lastActivityTime],
    ['badgeCompletionTime', courseraBadgeRow?.badgeCompletionTime],
  ]).lastActivityAt;

  return evaluateTrueInactivity(
    {
      lastLoginAt: user.lastLoginAt,
      lastMemberEventAt: latestMemberEvent?.createdAt ?? null,
      lastSkillMissionEventAt: latestSkillMissionEvent?.createdAt ?? null,
      lastAiToolAt: latestAiTool?.createdAt ?? null,
      lastAssessmentAt: user.assessmentCompletedAt,
      lastInterviewSignalAt,
      lastTrainingCourseWorkAt: latestCourseWork?.updatedAt ?? null,
      lastStudyPlanAt: latestStudyPlan?.updatedAt ?? null,
      lastJobApplicationAt: latestJobApp?.createdAt ?? null,
      lastMemberMessageAt: latestMemberMessage?.createdAt ?? null,
      lastCourseProgressAt,
      lastCourseraCourseProgressAt,
      lastCourseraBadgeProgressAt,
      lastB4BActivityAt,
      lastXapiEventAt,
      hasProgramEnrollment: Boolean(activeProgramSlug),
      courseraEnrollmentApproved: user.courseraEnrollmentApproved,
      b4bCoverage,
      orgLastB4BSyncAt: orgSyncRow?.lastSyncedAt ?? null,
      hasSyncedCourseraRows: Boolean(courseraCourseRow || courseraBadgeRow || lastB4BActivityAt),
      hasUnresolvedXapiEvents,
      allCoursesComplete,
      hasAnyCourseProgress: courseProgressRows.length > 0,
    },
    opts,
  );
}
