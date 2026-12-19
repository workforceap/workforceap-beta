import { hasAssignedCourseEvidence } from '@/lib/coursera/scopedLearnerProgress';
import { courseraXapiEventsTablePresent } from '@/lib/coursera/progressQueries';
import { prisma } from '@/lib/db/prisma';
import { crossTenantOK } from '@/lib/tenant/withTenantScope';
import { DISCOVERED_COURSERA_PROGRAMS } from '@/lib/content/courseraDiscoveredCatalog';
import {
  fetchLearnerProgressFromB4B,
  getLearnerProgressLastActivity,
} from '@/lib/coursera/learnerProgress';
import { currentOrganizationEnrollments } from '@/lib/member/currentOrganizationEnrollments';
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

  if (!lastActivityAt) {
    return unverified('No verified learner activity timestamp');
  }
  if (snapshot.hasProgramEnrollment) {
    const syncReasons: string[] = [];
    if (snapshot.courseraEnrollmentApproved !== true) {
      syncReasons.push('Coursera seat is awaiting enrollment approval');
    }
    if (snapshot.b4bCoverage !== 'complete' || !validDate(snapshot.lastB4BActivityAt)) {
      syncReasons.push('No complete Coursera B4B activity history available');
    }
    const staleMs = COURSERA_SYNC_STALE_HOURS * 60 * 60 * 1000;
    const orgSyncValid = validDate(snapshot.orgLastB4BSyncAt);
    if (orgSyncValid && now.getTime() - orgSyncValid.getTime() > staleMs) {
      syncReasons.push(`Organization Coursera B4B sync is older than ${COURSERA_SYNC_STALE_HOURS}h`);
    } else if (!orgSyncValid) {
      syncReasons.push('No verified Coursera B4B sync recorded for organization');
    }
    if (snapshot.hasUnresolvedXapiEvents) {
      syncReasons.push('Unresolved or unmapped Coursera xAPI events exist for this learner');
    }
    if (!snapshot.hasSyncedCourseraRows) {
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

  return {
    verdict: 'true_inactivity',
    lastActivityAt,
    daysSinceAnyActivity,
    activeSources: [],
    reasons: [`No verified portal or Coursera activity for ${daysSinceAnyActivity} days`],
  };
}

function unverified(reason: string): TrueInactivityClassification {
  return {
    verdict: 'sync_unverified',
    lastActivityAt: null,
    daysSinceAnyActivity: 0,
    activeSources: [],
    reasons: [reason],
  };
}

type InactivityOptions = {
  organizationId?: string;
  now?: Date;
  activeWindowDays?: number;
  stallWindowDays?: number;
  skipB4B?: boolean;
  skipCache?: boolean;
};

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
  opts: InactivityOptions = {},
): Promise<TrueInactivityClassification> {
  // Missing evidence is not evidence of inactivity. A failed query (including
  // xAPI) must not silently look like an empty history.
  try {
    return await readActivity(userId, opts);
  } catch {
    return unverified('Could not read all activity signals');
  }
}

async function readActivity(userId: string, opts: InactivityOptions) {
  const user = await crossTenantOK(() => prisma.user.findUnique({
    where: { id: userId, ...(opts.organizationId ? { organizationId: opts.organizationId } : {}) },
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
        select: { organizationId: true, programSlug: true, curriculumVersion: true, isPrimary: true },
      },
    },
  }));

  if (!user) return unverified('Member record not found');

  const current = currentOrganizationEnrollments(user);
  if (current.foreignOnly) return unverified('No enrollment in the current organization');
  const { programSlug: activeProgramSlug } = resolveTrainingProgressAssignment(
    current.enrolledProgram,
    current.enrollments,
  );
  if (!activeProgramSlug && current.enrollments.length) return unverified('No current program assignment');
  const normalizedEmail = user.email?.trim().toLowerCase() || null;

  const [
    [activity],
    latestAiTool,
    latestCourseWork,
    latestStudyPlan,
    latestJobApp,
    latestMemberMessage,
    identityMappings,
    orgSyncRow,
  ] = await Promise.all([
    // An admin override can create a skill-checkpoint event. Neither it nor
    // staff/cron events are evidence of learner activity. Preserve null metadata.
    prisma.$queryRaw<Array<{ member_at: Date | null; mission_at: Date | null }>>`
      SELECT MAX(created_at) AS member_at,
        MAX(created_at) FILTER (WHERE entity_type = 'skill_checkpoint') AS mission_at
      FROM member_events
      WHERE user_id = ${userId}
        AND event_name <> ALL(${[...SYSTEM_ONLY_MEMBER_EVENT_NAMES]}::text[])
        AND metadata->>'adminOverride' IS DISTINCT FROM 'true'
    `,
    prisma.aIToolResult.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
    prisma.trainingCourseWork.findFirst({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      select: { updatedAt: true },
    }),
    prisma.trainingStudyPlan.findFirst({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      select: { updatedAt: true },
    }),
    prisma.jobApplication.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
    prisma.message.findFirst({
      where: { thread: { memberId: userId }, authorId: userId },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    }),
    prisma.courseraIdentityMapping.findMany({
      where: { userId },
      select: { courseraEmail: true },
    }),
    prisma.courseraCourseProgress.findFirst({
      where: { organizationId: user.organizationId, source: 'b4b_sync' },
      orderBy: { lastSyncedAt: 'desc' },
      select: { lastSyncedAt: true },
    }),
  ]);

  if (!activity) return unverified('Member activity unavailable');
  const emailCandidates = Array.from(
    new Set(
      [
        normalizedEmail,
        ...identityMappings.map((m) => m.courseraEmail?.trim().toLowerCase() ?? null),
      ].filter((e): e is string => Boolean(e)),
    ),
  );

  const scopedLearner = {
    organizationId: user.organizationId,
    OR: [
      { userId },
      ...(emailCandidates.length ? [{ userId: null, externalEmail: { in: emailCandidates } }] : []),
    ],
  };

  // Independent maxima matter: the most recent completion can be on a row
  // with no lastActivityTime. Sync/rollup timestamps are never study dates.
  const [local, courses, badges] = await Promise.all([
    prisma.courseProgress.aggregate({
      where: { userId },
      _max: { lastActivityAt: true, completedAt: true },
    }),
    prisma.courseraCourseProgress.aggregate({
      where: scopedLearner,
      _max: { lastActivityTime: true, completionTime: true },
    }),
    prisma.courseraBadgeProgress.aggregate({
      where: scopedLearner,
      _max: { lastActivityTime: true, badgeCompletionTime: true },
    }),
  ]);
  const lastCourseProgressAt = latestOf([
    ['lastActivityAt', local._max.lastActivityAt],
    ['completedAt', local._max.completedAt],
  ]).lastActivityAt;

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
          programSlug: activeProgramSlug,
          skipCache: opts.skipCache,
        });
        b4bCoverage = hasAssignedCourseEvidence(activeProgramSlug, b4bProgress) ? b4bProgress.coverage ?? 'unavailable' : 'unavailable';
        lastB4BActivityAt = getLearnerProgressLastActivity(b4bProgress);
        const trainingView = await loadMemberProgramTrainingView({
          userId,
          programSlug: activeProgramSlug,
          b4bProgress,
        });
        if (!trainingView) return unverified('Current training progress could not be verified');
        allCoursesComplete = trainingView.allCoursesComplete;
      } catch {
        b4bCoverage = 'unavailable';
      }
    } else {
      b4bCoverage = 'unavailable';
    }
  }

  // The xAPI table is created on first ingest. Absence is different
  // from a failed read; errors propagate to the unverified fallback.
  let lastXapiEventAt: Date | null = null;
  let hasUnresolvedXapiEvents = false;
  if (await courseraXapiEventsTablePresent()) {
    const [xapi] = await prisma.$queryRaw<
      Array<{ latest_received: Date | null; unresolved_count: bigint | number }>
    >`
      SELECT MAX(received_at) AS latest_received,
        COUNT(*) FILTER (WHERE completion_status IN ('unresolved_course', 'unmatched', 'error', 'received')
          OR error IS NOT NULL) AS unresolved_count
      FROM coursera_xapi_events
      WHERE organization_id = ${user.organizationId}
        AND (matched_user_id = ${userId}
          OR (matched_user_id IS NULL AND LOWER(actor_email) = ANY(${emailCandidates}::text[])))
    `;
    if (!xapi) return unverified('Coursera xAPI status unavailable');
    lastXapiEventAt = xapi.latest_received;
    hasUnresolvedXapiEvents = Number(xapi.unresolved_count) > 0;
  }

  const lastInterviewSignalAt = latestOf([
    ['requested', user.interviewRequestedAt],
    ['completed', user.interviewCompletedAt],
  ]).lastActivityAt;
  const lastCourseraCourseProgressAt = latestOf([
    ['lastActivityTime', courses._max.lastActivityTime],
    ['completionTime', courses._max.completionTime],
  ]).lastActivityAt;
  const lastCourseraBadgeProgressAt = latestOf([
    ['lastActivityTime', badges._max.lastActivityTime],
    ['badgeCompletionTime', badges._max.badgeCompletionTime],
  ]).lastActivityAt;

  return evaluateTrueInactivity(
    {
      lastLoginAt: user.lastLoginAt,
      lastMemberEventAt: activity.member_at,
      lastSkillMissionEventAt: activity.mission_at,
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
      hasSyncedCourseraRows: Boolean(lastCourseraCourseProgressAt || lastCourseraBadgeProgressAt || lastB4BActivityAt),
      hasUnresolvedXapiEvents,
      allCoursesComplete,
      hasAnyCourseProgress: lastCourseProgressAt !== null,
    },
    opts,
  );
}
