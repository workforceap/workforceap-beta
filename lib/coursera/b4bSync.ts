/**
 * Coursera For Business (B4B) → CourseProgress sync.
 *
 * Intentionally does NOT `import 'server-only'`: this lets the pure
 * `computeCourseProgressUpdate` helper run under `node --test` (matches
 * the b4bClient.ts / testAccountHeuristic.ts pattern). The actual sync
 * function (`syncCourseraB4BEnrollmentReports`) reaches process.env and
 * the Prisma client, so it would never execute in the browser anyway.
 */

import { CourseProgressStatus } from '@prisma/client';

import {
  canonicalizeProgramSlug,
  programSlugReadCandidates,
  programSlugsEquivalent,
} from '@/lib/content/programSlug';
import { prisma } from '@/lib/db/prisma';
import { COURSERA_B4B_REPORT_CAP, COURSERA_B4B_USER_LOOKUP_CAP } from '@/lib/db/scanCaps';
import {
  loadCanonicalMappingsForCourseraIds,
  type CanonicalMappingIndex,
} from '@/lib/coursera/canonicalMapping';
import {
  loadCurriculumMappingsForCourseraIds,
  resolveProviderCourseMappings,
} from '@/lib/coursera/curriculumMapping';
import { captureApiError } from '@/lib/observability/captureApiError';
import { invalidateLearnerProgressCacheForEmail } from '@/lib/coursera/learnerProgress';
import { upsertMergedCourseProgress } from '@/lib/coursera/upsertMergedCourseProgress';
import { fetchCourseraWithTransientRetry } from '@/lib/coursera/b4bClient';
import {
  enrollmentActivityMilliseconds,
  nextEnrollmentReportStart,
} from '@/lib/coursera/enrollmentReportFields';
export { nextEnrollmentReportStart } from '@/lib/coursera/enrollmentReportFields';
import { resolveUserIdsByCourseraEmails } from '@/lib/coursera/resolveUserIdByEmail';
import { upsertCourseraCourseProgress } from '@/lib/coursera/upsertCourseraCourseProgress';
import { getDefaultOrganizationId } from '@/lib/tenant/organization';
import {
  courseCompletionMilestoneRef,
  hasValidatedTrainingStarted,
} from '@/lib/coursera/milestones';
import type { CurriculumAssignment } from '@/lib/member/curriculumAssignment';
import {
  matchLearningPathReport,
  rawProgressProgramSlug,
  resolveReportCollection,
  withLearnedCollections,
} from '@/lib/coursera/learningPathAttribution';

const B4B_OAUTH_URL = 'https://api.coursera.com/oauth2/client_credentials/token';
const B4B_API_BASE = 'https://api.coursera.com/ent';

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

export type B4BEnrollmentReport = {
  id: string;
  programId: string;
  externalId: string; // email
  contentId: string;
  contentType: string;
  isCompleted: boolean;
  lastActivityAt: number; // epoch ms
  enrolledAt: number; // epoch ms
  overallProgress: number; // 0–100
  membershipState: string;
  updatedAt: number; // epoch ms
  contentName: string;
  contentSlug: string;
  fullName: string;
  email: string;
  programName: string;
  programSlug: string;
  collectionId?: string | null;
  collectionName?: string | null;
};

export type RawB4BEnrollmentReport = Partial<B4BEnrollmentReport> & {
  lastActivity?: number | null;
};

export type B4BUnknownCourseDetail = {
  email: string;
  courseraCourseSlug: string;
  courseName: string;
  /** Learning Path the learner took the course under, when B4B says. */
  collectionName?: string | null;
  /** WAP program of that path, when the path is registered and resolved. */
  collectionProgramSlug?: string | null;
};

export type B4BProgressRowAccounting = {
  incrementCourses: boolean;
  incrementUnknownCourses: boolean;
  incrementLearningPaths: boolean;
  incrementUnmatched: boolean;
  /** Linked user, unmapped course: counted on `upsertedUnknown`. */
  incrementUnknown: boolean;
  unknownCourseDetail: B4BUnknownCourseDetail | null;
  writeCanonicalProgress: boolean;
};

/**
 * Decide how one B4B enrollmentReports row updates sync counters.
 *
 * Raw progress is written for every identified row before this runs. These
 * flags only describe course_progress promotion and the admin-facing
 * unknown-course list:
 *   - A Learning Path row is program-level — never an unknown course.
 *   - Unmatched emails (no WAP user) increment unmatched, never the
 *     unknown-course details list (there is no member to map onto).
 *   - Only a linked user with zero course-progress targets produces a
 *     `unknownCourseDetail` the admin roster can act on.
 */
export function accountB4BProgressRow(args: {
  email: string;
  userId: string | null;
  isLearningPath: boolean;
  progressTargetCount: number;
  contentSlug: string;
  contentName: string;
  collectionName?: string | null;
  collectionProgramSlug?: string | null;
}): B4BProgressRowAccounting {
  if (args.isLearningPath) {
    return {
      incrementCourses: false,
      incrementUnknownCourses: false,
      incrementLearningPaths: true,
      incrementUnmatched: args.userId == null,
      incrementUnknown: false,
      unknownCourseDetail: null,
      writeCanonicalProgress: false,
    };
  }

  const unmapped = args.progressTargetCount === 0;
  if (args.userId == null) {
    return {
      incrementCourses: true,
      incrementUnknownCourses: unmapped,
      incrementLearningPaths: false,
      incrementUnmatched: true,
      incrementUnknown: false,
      unknownCourseDetail: null,
      writeCanonicalProgress: false,
    };
  }
  if (unmapped) {
    return {
      incrementCourses: true,
      incrementUnknownCourses: true,
      incrementLearningPaths: false,
      incrementUnmatched: false,
      incrementUnknown: true,
      unknownCourseDetail: {
        email: args.email,
        courseraCourseSlug: args.contentSlug,
        courseName: args.contentName,
        collectionName: args.collectionName ?? null,
        collectionProgramSlug: args.collectionProgramSlug ?? null,
      },
      writeCanonicalProgress: false,
    };
  }
  return {
    incrementCourses: true,
    incrementUnknownCourses: false,
    incrementLearningPaths: false,
    incrementUnmatched: false,
    incrementUnknown: false,
    unknownCourseDetail: null,
    writeCanonicalProgress: true,
  };
}

export type B4BSyncResult = {
  scanned: number;
  upserted: number;
  upsertedKnown: number;
  upsertedUnknown: number;
  /**
   * Every (email, course) skipped for course_progress because the Coursera
   * course has no canonical mapping yet. The raw progress row IS written —
   * this list exists so an admin can see exactly which courses need a
   * mapping instead of discovering the gap as a deflated % on the roster.
   * Surfaced via logCronRun('cron_coursera_b4b_sync', result) metadata.
   */
  unknownCourseDetails: B4BUnknownCourseDetail[];
  upsertedUnmatched: number;
  /**
   * Enrollment rows that are a Learning Path itself (Coursera's program-level
   * progress), not a course. Written to raw progress under the path's WAP
   * program and never counted as unknown courses.
   */
  learningPathRows: number;
  skippedNoEmail: number;
  errors: number;
  byUser: Record<
    string,
    { courses: number; unknownCourses: number; learningPaths?: number; error?: string }
  >;
  /**
   * Coursera enrollmentReports `start` offset for the next cron run.
   * Persisted via `logCronRun('cron_coursera_b4b_sync', result)` metadata.
   * `null` means the pager wrapped (next run starts at 0).
   */
  nextStart: number | null;
  capped: boolean;
  continuationScope: { providerOrgId: string; organizationId: string };
};

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Normalize the enrollmentReports wire shape before any dedupe or merge. */
export function normalizeB4BEnrollmentReport(
  raw: RawB4BEnrollmentReport,
): B4BEnrollmentReport {
  const email = (raw.email || raw.externalId || '').trim().toLowerCase();
  return {
    id: raw.id?.trim() || '',
    programId: raw.programId?.trim() || '',
    externalId: (raw.externalId || raw.email || '').trim(),
    contentId: raw.contentId?.trim() || '',
    contentType: raw.contentType?.trim() || '',
    isCompleted: raw.isCompleted === true,
    lastActivityAt: enrollmentActivityMilliseconds(raw) ?? 0,
    enrolledAt: finiteNumber(raw.enrolledAt),
    overallProgress: finiteNumber(raw.overallProgress),
    membershipState: raw.membershipState?.trim() || '',
    updatedAt: finiteNumber(raw.updatedAt),
    contentName: raw.contentName?.trim() || raw.contentId?.trim() || 'Unknown Coursera course',
    contentSlug: raw.contentSlug?.trim() || '',
    fullName: raw.fullName?.trim() || '',
    email,
    programName: raw.programName?.trim() || '',
    programSlug: raw.programSlug?.trim() || raw.programId?.trim() || 'coursera-unmapped',
    collectionId: raw.collectionId?.trim() || null,
    collectionName: raw.collectionName?.trim() || null,
  };
}

export function planB4BRowWrite(args: {
  report: B4BEnrollmentReport;
  userId: string | null;
  canonicalMapping: { programSlug: string; courseSlug: string } | null;
}): {
  writeRawProgress: true;
  canonicalProgress: {
    userId: string;
    programSlug: string;
    courseSlug: string;
  } | null;
} {
  const canonicalProgress = args.userId && args.canonicalMapping
    ? {
        userId: args.userId,
        programSlug: canonicalizeProgramSlug(args.canonicalMapping.programSlug),
        courseSlug: args.canonicalMapping.courseSlug,
      }
    : null;
  return { writeRawProgress: true, canonicalProgress };
}

/* ------------------------------------------------------------------ */
/*  Auth                                                               */
/* ------------------------------------------------------------------ */

async function getB4BToken(): Promise<string> {
  const clientId = process.env.COURSERA_B4B_CLIENT_ID?.trim();
  const clientSecret = process.env.COURSERA_B4B_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new Error('Missing COURSERA_B4B_CLIENT_ID or COURSERA_B4B_CLIENT_SECRET');
  }

  const resp = await fetchCourseraWithTransientRetry(B4B_OAUTH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
    },
    body: 'grant_type=client_credentials',
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`B4B OAuth ${resp.status}: ${text}`);
  }

  const json = (await resp.json()) as { access_token?: string };
  if (!json.access_token) throw new Error('B4B OAuth response missing access_token');
  return json.access_token;
}

/* ------------------------------------------------------------------ */
/*  Enrollment report fetch (paginated)                                */
/* ------------------------------------------------------------------ */

/**
 * Provider-fetch failures throw before writing `continuationScope` / `nextStart`,
 * so the failed window is retried. Fetched windows with isolated per-row errors
 * persist `continuationScope` + `nextStart` (`status: 'error'`) and advance so
 * one bad record cannot pin the cursor forever; unscoped legacy logs restart at 0.
 */
async function readB4BResumeStart(scope: B4BSyncResult['continuationScope']): Promise<number> {
  const last = await prisma.workflowDiagnostic.findFirst({
    where: {
      workflow: 'cron_coursera_b4b_sync', status: { in: ['ok', 'error'] },
      AND: [
        { metadata: { path: ['continuationScope', 'providerOrgId'], equals: scope.providerOrgId } },
        { metadata: { path: ['continuationScope', 'organizationId'], equals: scope.organizationId } },
      ],
    },
    orderBy: { createdAt: 'desc' },
    select: { metadata: true },
  });
  const meta = last?.metadata;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return 0;
  const raw = (meta as Record<string, unknown>).nextStart;
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
}

/**
 * Fetch one incremental window of enrollment reports.
 *
 * Hard-capped at `COURSERA_B4B_REPORT_CAP` per cron run. The next run
 * continues from `nextStart` stored on the latest scoped
 * `cron_coursera_b4b_sync` workflowDiagnostic (see `readB4BResumeStart`).
 * When Coursera reports no further page, `nextStart` is 0 so the following
 * run wraps to the beginning of the catalog.
 */
async function fetchEnrollmentReports(
  token: string,
  orgId: string,
  startAt: number,
): Promise<{ reports: B4BEnrollmentReport[]; nextStart: number | null; capped: boolean }> {
  const results: B4BEnrollmentReport[] = [];
  let start = startAt;
  const limit = Math.min(1000, COURSERA_B4B_REPORT_CAP);
  let pagesFetched = 0;

  while (results.length < COURSERA_B4B_REPORT_CAP) {
    if (pagesFetched++ >= 10) return { reports: results, nextStart: start, capped: true };
    const pageLimit = Math.min(limit, COURSERA_B4B_REPORT_CAP - results.length);
    const url = `${B4B_API_BASE}/api/businesses.v1/${orgId}/enrollmentReports?start=${start}&limit=${pageLimit}`;
    const resp = await fetchCourseraWithTransientRetry(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Enrollment reports ${resp.status}: ${text}`);
    }

    const json = (await resp.json()) as {
      elements?: RawB4BEnrollmentReport[];
      paging?: { next?: number | string; total?: number };
    };

    const batch = (json.elements ?? []).map(normalizeB4BEnrollmentReport);
    results.push(...batch);

    const next = nextEnrollmentReportStart({
      start,
      batchLength: batch.length,
      limit: pageLimit,
      total: json.paging?.total,
      next: json.paging?.next,
    });
    if (next === null) {
      return { reports: results, nextStart: startAt > 0 ? 0 : null, capped: false };
    }
    start = next;
  }

  return { reports: results, nextStart: start, capped: true };
}

/* ------------------------------------------------------------------ */
/*  Catalog mapping helpers                                            */
/* ------------------------------------------------------------------ */

export function selectCanonicalB4BMapping(args: {
  dbMapping: { programSlug: string; courseSlug: string } | null;
  staticMappings: ReadonlyArray<{ programSlug: string; courseSlug: string }>;
}): { programSlug: string; courseSlug: string } | null {
  if (args.dbMapping) {
    return {
      programSlug: canonicalizeProgramSlug(args.dbMapping.programSlug),
      courseSlug: args.dbMapping.courseSlug,
    };
  }
  const distinct = Array.from(
    new Map(
      args.staticMappings.map((mapping) => {
        const canonical = {
          programSlug: canonicalizeProgramSlug(mapping.programSlug),
          courseSlug: mapping.courseSlug,
        };
        return [`${canonical.programSlug}|${canonical.courseSlug}`, canonical] as const;
      }),
    ).values(),
  );
  return distinct.length === 1 ? distinct[0] : null;
}

/* ------------------------------------------------------------------ */
/*  CourseProgress merge logic (pure, unit-tested)                      */
/* ------------------------------------------------------------------ */

/**
 * Subset of `B4BEnrollmentReport` fields the merge helper actually needs.
 * Kept intentionally narrow so tests can construct fixtures without
 * fabricating unrelated Coursera fields.
 */
export type B4BProgressInput = {
  /** Coursera says the course is fully done. */
  isCompleted: boolean;
  /** 0–100, course-level. May round to 0 when only a single quiz is done. */
  overallProgress: number | null | undefined;
  /** Epoch milliseconds. May be 0 / null when the learner has never engaged. */
  lastActivityAt: number | null | undefined;
};

/**
 * Inputs to `mergeB4BProgressSignals`: the per-course rows from each B4B
 * data source. Either side may be undefined (course missing from gradebook,
 * or enrollment-reports fetch failed), but at least one must be supplied.
 */
export type B4BSignalSources = {
  enrollment: {
    isCompleted?: boolean;
    overallProgress?: number | null;
    lastActivityAt?: number | null;
  } | null;
  gradebook: {
    overallProgress?: number | null;
    lastActivityAt?: number | null;
  } | null;
};

/**
 * Combine the two B4B progress signals into the single `B4BProgressInput`
 * shape the existing `computeCourseProgressUpdate` ladder accepts.
 *
 * Why both sources matter:
 *
 *   - `enrollmentReports.overallProgress` is COURSE-LEVEL and aggressively
 *     rounded — a learner who has finished one quiz of a multi-week course
 *     shows up as 0% there. That stuck the dashboard ring on 0% even when
 *     the learner had genuine engagement.
 *
 *   - `courseGradebookReports.overallProgress` is item-level and surfaces
 *     single-digit percentages for early progress (e.g. one quiz → 9%). It
 *     also tracks `lastActivityAt` more reliably (the gradebook updates
 *     immediately on item completion; the enrollment rollup lags).
 *
 * We pick the MAX of the two `overallProgress` values (gradebook is more
 * granular but occasionally lags after re-aggregation), and the most recent
 * `lastActivityAt`. `isCompleted` only comes from enrollmentReports —
 * gradebook doesn't carry a course-level done flag.
 *
 * Pure: takes plain values, no I/O, no Date juggling. Safe to unit test
 * without spinning up Prisma.
 */
export function mergeB4BProgressSignals(sources: B4BSignalSources): B4BProgressInput {
  const enr = sources.enrollment;
  const gb = sources.gradebook;

  const isCompleted = enr?.isCompleted === true;

  const enrPct = typeof enr?.overallProgress === 'number' ? enr.overallProgress : 0;
  const gbPct = typeof gb?.overallProgress === 'number' ? gb.overallProgress : 0;
  // Prefer the larger of the two — gradebook is more granular when present,
  // but if enrollmentReports happens to be ahead (rare, during gradebook
  // re-aggregation) we don't want to regress.
  const overallProgress = Math.max(enrPct, gbPct);

  const enrAct =
    typeof enr?.lastActivityAt === 'number' && enr.lastActivityAt > 0
      ? enr.lastActivityAt
      : 0;
  const gbAct =
    typeof gb?.lastActivityAt === 'number' && gb.lastActivityAt > 0
      ? gb.lastActivityAt
      : 0;
  const lastActivityMax = Math.max(enrAct, gbAct);
  const lastActivityAt = lastActivityMax > 0 ? lastActivityMax : null;

  return {
    isCompleted,
    overallProgress,
    lastActivityAt,
  };
}

/** Subset of the existing `CourseProgress` row needed for the merge. */
export type ExistingCourseProgress = {
  status: CourseProgressStatus;
  percentComplete: number;
  lastActivityAt: Date | null;
} | null;

export type MergedCourseProgress = {
  status: CourseProgressStatus;
  percentComplete: number;
  lastActivityAt: Date | null;
};

/**
 * Read-before-write merge for B4B enrollment data → CourseProgress row.
 *
 * Why this exists (and why future devs MUST NOT "simplify" it):
 *
 *   1. Coursera B4B `enrollmentReports.overallProgress` is COURSE-LEVEL and
 *      rounds to 0 when only a single quiz (typically <5% of the course)
 *      is complete. Naive sync would write `NOT_STARTED` for a learner who
 *      genuinely just started — visible idle on the dashboard hero ring.
 *      The `lastActivityAt > 0` check upgrades these to `IN_PROGRESS`.
 *
 *   2. xAPI statements credit COMPLETED *before* B4B's enrollmentReports
 *      reflect it (Coursera's internal aggregation lags by hours). Without
 *      a downgrade guard, the next B4B sync would overwrite an xAPI-credited
 *      COMPLETED back to IN_PROGRESS or NOT_STARTED, and the learner sees
 *      their certificate disappear. The ladder below ensures status only
 *      ever moves forward (NOT_STARTED → IN_PROGRESS → COMPLETED).
 *
 *   3. `percentComplete` similarly never goes down. xAPI may have credited a
 *      learner with 80% based on per-item events while B4B's coarse rollup
 *      still says 30%. We pick the max.
 *
 *   4. `lastActivityAt` is the more recent of (existing, B4B) — neither
 *      side is authoritative, but we always want the latest signal.
 */
export function computeCourseProgressUpdate(
  existing: ExistingCourseProgress,
  report: B4BProgressInput,
): MergedCourseProgress {
  const reportPct = typeof report.overallProgress === 'number' ? report.overallProgress : 0;
  const reportActivityMs =
    typeof report.lastActivityAt === 'number' && report.lastActivityAt > 0
      ? report.lastActivityAt
      : null;

  // ── Status from B4B alone ──────────────────────────────────────────────
  // Promote to IN_PROGRESS even when overallProgress rounds to 0, as long
  // as we have a `lastActivityAt` signal. This is the "started a quiz, hasn't
  // yet finished anything visible" case that previously stuck on NOT_STARTED.
  let newStatus: CourseProgressStatus;
  if (report.isCompleted) {
    newStatus = CourseProgressStatus.COMPLETED;
  } else if (reportPct > 0 || reportActivityMs != null) {
    newStatus = CourseProgressStatus.IN_PROGRESS;
  } else {
    newStatus = CourseProgressStatus.NOT_STARTED;
  }

  // ── Final status ladder (never downgrade) ──────────────────────────────
  // Once a learner is COMPLETED we never demote them. If existing is
  // IN_PROGRESS and B4B would say NOT_STARTED, we keep IN_PROGRESS — B4B
  // sometimes briefly returns missing/zero rows during its own re-aggregation.
  let finalStatus: CourseProgressStatus;
  if (existing?.status === CourseProgressStatus.COMPLETED) {
    finalStatus = CourseProgressStatus.COMPLETED;
  } else if (newStatus === CourseProgressStatus.COMPLETED) {
    finalStatus = CourseProgressStatus.COMPLETED;
  } else if (
    existing?.status === CourseProgressStatus.IN_PROGRESS &&
    newStatus === CourseProgressStatus.NOT_STARTED
  ) {
    finalStatus = CourseProgressStatus.IN_PROGRESS;
  } else {
    finalStatus = newStatus;
  }

  // ── percentComplete: prefer the larger of (existing, new). ─────────────
  // 100 when COMPLETED so the dashboard ring matches the status pill even
  // if B4B is still catching up (e.g. xAPI-credited completion not yet in
  // the enrollmentReport overallProgress field).
  const newPct = report.isCompleted ? 100 : reportPct;
  const existingPct = existing?.percentComplete ?? 0;
  let finalPct = Math.max(existingPct, newPct);
  if (finalStatus === CourseProgressStatus.COMPLETED) finalPct = 100;

  // ── lastActivityAt: pick whichever is more recent. ─────────────────────
  const existingActivityMs = existing?.lastActivityAt
    ? existing.lastActivityAt.getTime()
    : 0;
  const candidateMs = reportActivityMs ?? 0;
  const finalActivityMs = Math.max(existingActivityMs, candidateMs);
  const finalActivity =
    finalActivityMs > 0
      ? new Date(finalActivityMs)
      : (existing?.lastActivityAt ?? null);

  return {
    status: finalStatus,
    percentComplete: finalPct,
    lastActivityAt: finalActivity,
  };
}

/* ------------------------------------------------------------------ */
/*  User.enrolledProgram auto-sync decision (pure, unit-tested)        */
/* ------------------------------------------------------------------ */

export type EnrolledProgramSyncDecision =
  | { action: 'none' }
  | { action: 'set'; programSlug: string }
  | { action: 'mismatch'; existingEnrolledProgram: string; suggestedProgramSlug: string };

/**
 * Decide whether `syncUserFromB4B` may write `User.enrolledProgram`.
 *
 * AUDIT fix: the sync used to pick the Coursera program group with the most
 * activity and stamp it onto `User.enrolledProgram` whenever it differed
 * from what was on file — including when the member already had a non-null
 * program set (e.g. by a counselor). A member with old Coursera activity in
 * Program B would get silently flipped back to Program B on the next
 * passive dashboard render, even after being deliberately re-enrolled in
 * Program A.
 *
 * Rule: auto-sync may only SET `enrolledProgram` when it is currently
 * `null` (and `planCourseraSyncPrimary` withholds even that when a primary
 * `CourseEnrollment` names a different program). It must never overwrite a non-null value — if the Coursera
 * signal disagrees with a non-null existing value, that's a `mismatch` for
 * staff to see (via `recordWorkflowDiagnostic` + an `auditLog` entry in the
 * caller), not a silent write.
 */
export function decideEnrolledProgramSync(args: {
  existingEnrolledProgram: string | null;
  chosenProgramSlug: string;
}): EnrolledProgramSyncDecision {
  const { existingEnrolledProgram, chosenProgramSlug } = args;
  if (existingEnrolledProgram === null) {
    return { action: 'set', programSlug: chosenProgramSlug };
  }
  if (programSlugsEquivalent(existingEnrolledProgram, chosenProgramSlug)) {
    return { action: 'none' };
  }
  return {
    action: 'mismatch',
    existingEnrolledProgram,
    suggestedProgramSlug: chosenProgramSlug,
  };
}

export type CourseraPrimaryPlan = {
  /**
   * True only when this run may clear `isPrimary` and make the chosen
   * Coursera program primary. When false the caller must not clear primary
   * and must omit `isPrimary` from every candidate's `update` payload, so an
   * existing primary that is also a Coursera candidate is never demoted.
   */
  movePrimary: boolean;
  /** What to do with the leftover `User.enrolledProgram` pointer. */
  enrolledProgram: EnrolledProgramSyncDecision;
  /** The member's primary program after the sync, or null when none. */
  primaryProgramSlug: string | null;
};

/**
 * Decide whether `syncUserFromB4B` may move `CourseEnrollment.isPrimary`.
 *
 * Dashboard, training and xAPI credit follow the primary `CourseEnrollment`,
 * so the protection must read it, not only the leftover `User.enrolledProgram`
 * pointer:
 *
 *   - An existing primary enrollment is staff's assignment. Coursera activity
 *     never clears or replaces it, even when `enrolledProgram` is null. A
 *     different Coursera winner is reported as a mismatch.
 *   - With no primary enrollment, a non-null `enrolledProgram` that disagrees
 *     with Coursera is a mismatch: no row becomes primary.
 *   - Only with no primary enrollment and a null or matching pointer may the
 *     Coursera winner become primary.
 *
 * Retired aliases of the same program count as a match.
 */
export function planCourseraSyncPrimary(args: {
  existingEnrolledProgram: string | null;
  existingPrimaryProgram: string | null;
  chosenProgramSlug: string;
}): CourseraPrimaryPlan {
  const { existingEnrolledProgram, existingPrimaryProgram, chosenProgramSlug } = args;
  if (existingPrimaryProgram !== null) {
    const enrolledProgram = programSlugsEquivalent(existingPrimaryProgram, chosenProgramSlug)
      ? decideEnrolledProgramSync({ existingEnrolledProgram, chosenProgramSlug })
      : {
          action: 'mismatch' as const,
          existingEnrolledProgram: existingEnrolledProgram ?? existingPrimaryProgram,
          suggestedProgramSlug: chosenProgramSlug,
        };
    return { movePrimary: false, enrolledProgram, primaryProgramSlug: existingPrimaryProgram };
  }
  const enrolledProgram = decideEnrolledProgramSync({ existingEnrolledProgram, chosenProgramSlug });
  const movePrimary = enrolledProgram.action !== 'mismatch';
  return {
    movePrimary,
    enrolledProgram,
    primaryProgramSlug: movePrimary ? chosenProgramSlug : null,
  };
}

/* ------------------------------------------------------------------ */
/*  Main sync                                                          */
/* ------------------------------------------------------------------ */

export async function syncCourseraB4BEnrollmentReports(): Promise<B4BSyncResult> {
  const orgId = process.env.COURSERA_ORG_ID?.trim();
  if (!orgId) throw new Error('Missing COURSERA_ORG_ID');

  const token = await getB4BToken();
  const defaultOrganizationId = await getDefaultOrganizationId();
  const continuationScope = { providerOrgId: orgId, organizationId: defaultOrganizationId };
  const resumeStart = await readB4BResumeStart(continuationScope);
  const { reports, nextStart, capped } = await fetchEnrollmentReports(token, orgId, resumeStart);

  // Resolve only emails in this incremental window. Direct portal email first,
  // then coursera_identity_mappings — otherwise alt-email learners stay
  // unresolved forever on the org-wide cron (per-user syncUserFromB4B
  // already accepts an explicit wapUserId). Never hydrate the whole user
  // table — next cron continues from `nextStart`.
  const reportEmails = [
    ...new Set(
      reports
        .map((r) => r.email?.trim().toLowerCase())
        .filter((email): email is string => Boolean(email)),
    ),
  ];
  const userByEmail = await resolveUserIdsByCourseraEmails(reportEmails, {
    organizationId: defaultOrganizationId,
  });
  const resolvedUserIds = Array.from(new Set(userByEmail.values()));
  const resolvedUsers = resolvedUserIds.length > 0
    ? await prisma.user.findMany({
        where: {
          id: { in: resolvedUserIds },
          organizationId: defaultOrganizationId,
          deletedAt: null,
        },
        select: { id: true, organizationId: true },
        take: COURSERA_B4B_USER_LOOKUP_CAP,
      })
    : [];
  const organizationByUserId = new Map(
    resolvedUsers.map((user) => [user.id, user.organizationId] as const),
  );

  const result: B4BSyncResult = {
    scanned: reports.length,
    upserted: 0,
    upsertedKnown: 0,
    upsertedUnknown: 0,
    unknownCourseDetails: [],
    upsertedUnmatched: 0,
    learningPathRows: 0,
    skippedNoEmail: 0,
    errors: 0,
    byUser: {},
    nextStart,
    capped,
    continuationScope,
  };

  // Deduplicate by (email, contentId) — keep most recent updatedAt
  const deduped = new Map<string, B4BEnrollmentReport>();
  for (const r of reports) {
    // email is optional on B4B report rows; one malformed row must not
    // TypeError the whole sync run before the per-row error handling below.
    if (!r.email) {
      result.skippedNoEmail += 1;
      continue;
    }
    const key = `${r.email.toLowerCase()}|${r.contentId}`;
    const existing = deduped.get(key);
    if (!existing || (r.updatedAt ?? 0) > (existing.updatedAt ?? 0)) {
      deduped.set(key, r);
    }
  }

  const reportContentIds = Array.from(deduped.values()).map((report) => report.contentId);

  // Pre-load both mapping generations and every immutable learner assignment
  // for this capped provider window. Never query CourseEnrollment inside the
  // report loop: that would turn the org sync into an assignment N+1.
  const [canonicalMappings, curriculumMappings, assignmentRows]: [
    CanonicalMappingIndex,
    Awaited<ReturnType<typeof loadCurriculumMappingsForCourseraIds>>,
    Array<{
      userId: string;
      programSlug: string;
      curriculumVersion: string;
      isPrimary: boolean;
    }>,
  ] = await Promise.all([
    loadCanonicalMappingsForCourseraIds(reportContentIds),
    loadCurriculumMappingsForCourseraIds(reportContentIds),
    resolvedUserIds.length > 0
      ? prisma.courseEnrollment.findMany({
          where: {
            userId: { in: resolvedUserIds },
            organizationId: defaultOrganizationId,
          },
          select: {
            userId: true,
            programSlug: true,
            curriculumVersion: true,
            isPrimary: true,
          },
        })
      : Promise.resolve([]),
  ]);
  const assignmentsByUserId = new Map<string, CurriculumAssignment[]>();
  for (const row of assignmentRows) {
    const assignments = assignmentsByUserId.get(row.userId) ?? [];
    assignments.push({
      programSlug: row.programSlug,
      curriculumVersion: row.curriculumVersion,
      isPrimary: row.isPrimary,
    });
    assignmentsByUserId.set(row.userId, assignments);
  }

  const affectedUserIds = new Set<string>();

  // NOTE: gradebook merging now lives in `syncUserFromB4B` (the single-user
  // path used by dashboard auto-sync + admin "Sync from Coursera"). That path
  // already fetches one learner at a time, so the N gradebook calls collapse
  // to one per sync — no rate-limit concern. THIS cron-style cross-tenant
  // sync still uses enrollmentReports only because adding gradebook here
  // would mean one extra API call per learner per cron run (Coursera B4B
  // rate-limits aggressively), and the per-user path already covers the
  // dashboard ring case the gradebook signal was added for. See
  // `mergeB4BProgressSignals` for the merge logic.
  // A path's own row carries the collection id its course rows will cite, so
  // one pass over the batch teaches every collection before attribution.
  const learningPathIndex = withLearnedCollections(deduped.values());

  for (const report of deduped.values()) {
    const email = report.email.trim().toLowerCase();
    const userId = userByEmail.get(email) ?? null;

    const assignments = userId ? assignmentsByUserId.get(userId) ?? [] : [];
    // Is this row the Learning Path itself? Then it is program-level progress
    // with no course target. Otherwise, which path was the course taken under?
    const learningPath = matchLearningPathReport(report, learningPathIndex);
    const collection = learningPath ? null : resolveReportCollection(report, learningPathIndex);
    const collectionProgramSlug = collection?.programSlug ?? null;
    const mappingResolution =
      userId && !learningPath
        ? await resolveProviderCourseMappings({
            courseraCourseId: report.contentId,
            courseraCourseSlug: report.contentSlug,
            assignments,
            curriculumIndex: curriculumMappings,
            canonicalIndex: canonicalMappings,
            allowLegacyDiscovery: true,
            collectionProgramSlug,
          })
        : { targets: [], status: 'unmapped' };
    const progressTargets = userId ? mappingResolution.targets : [];

    try {
      const linkedOrganizationId = userId ? organizationByUserId.get(userId) : null;
      if (userId && !linkedOrganizationId) {
        throw new Error('Resolved Coursera user is missing an active organization');
      }

      // Raw progress is the lossless landing zone. It is written for linked,
      // unmatched, mapped, and unmapped rows alike; only a missing identity
      // string above is skipped.
      await upsertCourseraCourseProgress({
        externalEmail: email,
        externalName: report.fullName,
        courseraCourseId: report.contentId,
        courseraCourseSlug: report.contentSlug,
        courseName: report.contentName,
        collectionName: report.collectionName,
        collectionId: report.collectionId,
        programSlug: rawProgressProgramSlug({
          learningPath,
          collectionProgramSlug,
          targetProgramSlug: progressTargets[0]?.programSlug,
          fallbackProgramSlug: canonicalizeProgramSlug(
            report.programSlug || report.programId || 'coursera-unmapped',
          ),
        }),
        programName: report.programName,
        enrollmentAt: report.enrolledAt,
        lastActivityAt: report.lastActivityAt,
        updatedAt: report.updatedAt,
        overallProgress: report.overallProgress,
        isCompleted: report.isCompleted,
        userId,
        organizationId: linkedOrganizationId ?? defaultOrganizationId,
        source: 'b4b_sync',
      });

      result.upserted += 1;
      const userEntry = result.byUser[email] ?? { courses: 0, unknownCourses: 0 };
      const accounting = accountB4BProgressRow({
        email,
        userId,
        isLearningPath: Boolean(learningPath),
        progressTargetCount: progressTargets.length,
        contentSlug: report.contentSlug,
        contentName: report.contentName,
        collectionName: report.collectionName,
        collectionProgramSlug,
      });
      if (accounting.incrementLearningPaths) {
        userEntry.learningPaths = (userEntry.learningPaths ?? 0) + 1;
        result.learningPathRows += 1;
      }
      if (accounting.incrementCourses) userEntry.courses += 1;
      if (accounting.incrementUnknownCourses) userEntry.unknownCourses += 1;
      result.byUser[email] = userEntry;
      if (accounting.incrementUnmatched) result.upsertedUnmatched += 1;
      if (accounting.incrementUnknown) result.upsertedUnknown += 1;
      if (accounting.unknownCourseDetail) {
        result.unknownCourseDetails.push(accounting.unknownCourseDetail);
      }
      if (!accounting.writeCanonicalProgress || !userId) {
        continue;
      }

      for (const { programSlug, courseSlug, curriculumVersion } of progressTargets) {
        let newlyCompletedThisRow = false;
        let currentCourseWasStarted = false;
        let currentCourseIsStarted = false;
      // Read-before-write so we never downgrade an xAPI-credited COMPLETED
      // back to IN_PROGRESS, and never lower percentComplete when B4B's
      // coarse course-level rollup briefly trails the per-item xAPI signal.
      // See `computeCourseProgressUpdate` doc-comment for the full
      // rationale — this is exactly the kind of code that gets
      // "simplified" wrong. The find + upsert run in one transaction so
      // the read the merge decision is based on stays consistent with the
      // write, and both carry the transaction-local GUC context.
      await prisma.$transaction(async (tx) => {
        const existing = await tx.courseProgress.findUnique({
          where: {
            userId_programSlug_courseSlug: {
              userId,
              programSlug,
              courseSlug,
            },
          },
          select: {
            status: true,
            percentComplete: true,
            lastActivityAt: true,
          },
        });

        const merged = computeCourseProgressUpdate(existing, {
          isCompleted: report.isCompleted,
          overallProgress: report.overallProgress,
          lastActivityAt: report.lastActivityAt,
        });

        const completedAt =
          merged.status === CourseProgressStatus.COMPLETED
            ? new Date(report.updatedAt || Date.now())
            : null;

        currentCourseWasStarted = Boolean(
          existing && (
            existing.status !== CourseProgressStatus.NOT_STARTED ||
            existing.percentComplete > 0 ||
            existing.lastActivityAt != null
          ),
        );
        currentCourseIsStarted = Boolean(
          merged.status !== CourseProgressStatus.NOT_STARTED ||
          merged.percentComplete > 0 ||
          merged.lastActivityAt != null,
        );
        const { newlyCompleted } = await upsertMergedCourseProgress(tx, {
          userId,
          programSlug,
          courseSlug,
          courseId: report.contentId,
          merged,
          existing,
          completedAt,
          startedAt: report.enrolledAt ? new Date(report.enrolledAt) : null,
          updateStartedAt: report.enrolledAt ? new Date(report.enrolledAt) : null,
        });
        newlyCompletedThisRow = newlyCompleted;

      });

      affectedUserIds.add(userId);

      const newlyStartedThisRow =
        currentCourseIsStarted && !currentCourseWasStarted;
      if (newlyCompletedThisRow || newlyStartedThisRow) {
        // Batch sync may create counselor-only operational milestones, but it
        // must never send historical completion celebrations, award points,
        // or trigger the job-ready workflow. The cascade builder rejects the
        // celebration types for enterprise-sync sources.
        try {
          const currentRows = await prisma.courseProgress.findMany({
            take: COURSERA_B4B_REPORT_CAP,
            where: {
              userId,
              programSlug: { in: programSlugReadCandidates(programSlug) },
            },
            select: {
              courseSlug: true,
              status: true,
              percentComplete: true,
              lastActivityAt: true,
            },
          });
          const { loadValidatedProgramCourses } = await import(
            '@/lib/coursera/programCourseList'
          );
          const { detectMilestoneTransitions } = await import(
            '@/lib/coursera/milestones'
          );
          const { detectTrainingMilestone } = await import(
            '@/lib/milestoneCascade/detectCompletionMilestone'
          );
          const validated = await loadValidatedProgramCourses({
            organizationId: linkedOrganizationId!,
            programSlug,
            checkB4BContents: false,
            curriculumVersion,
          });
          const nextCompletedSlugs = currentRows
            .filter((row) => row.status === CourseProgressStatus.COMPLETED)
            .map((row) => row.courseSlug);
          const validatedSlugs = validated.courses.map((course) => course.slug);
          const currentCourseIsValidated = validatedSlugs.includes(courseSlug);
          const otherRowsWereStarted = hasValidatedTrainingStarted({
            rows: currentRows.filter((row) => row.courseSlug !== courseSlug),
            validatedSlugs,
          });
          const transitions = detectMilestoneTransitions({
            previous: {
              completedSlugs: nextCompletedSlugs.filter(
                (slug) => slug !== courseSlug,
              ),
              started:
                (currentCourseIsValidated && currentCourseWasStarted) ||
                otherRowsWereStarted,
            },
            next: {
              completedSlugs: nextCompletedSlugs,
              started:
                (currentCourseIsValidated && currentCourseIsStarted) ||
                otherRowsWereStarted,
              validatedSlugs,
            },
            courseSlugJustCompleted: newlyCompletedThisRow
              ? courseSlug
              : undefined,
          });
          const completedCount = nextCompletedSlugs.filter((slug) =>
            validatedSlugs.includes(slug),
          ).length;
          for (const milestoneType of transitions) {
            await detectTrainingMilestone({
              userId,
              milestoneType,
              milestoneRef:
                milestoneType === 'course_completed'
                  ? courseCompletionMilestoneRef(programSlug, courseSlug)
                  : programSlug,
              courseSlug,
              courseName: report.contentName,
              programSlug,
              completedCount,
              totalCourses: validated.courses.length,
              source: 'coursera-enterprise-sync',
            });
          }
        } catch (milestoneError) {
          // Progress is the source of truth. A downstream drafting/cascade
          // failure is observable and retryable, but must not turn a durable
          // B4B progress write into a misleading row-level sync failure.
          captureApiError(milestoneError, {
            route: 'coursera/b4b-sync',
            extra: {
              step: 'training-milestone',
              userId,
              programSlug,
              courseSlug,
            },
          });
        }
      }
      }
      result.upsertedKnown += 1;

    } catch (err) {
      result.errors += 1;
      const userEntry = result.byUser[email] ?? { courses: 0, unknownCourses: 0 };
      userEntry.error = err instanceof Error ? err.message : 'unknown';
      result.byUser[email] = userEntry;
      captureApiError(err, {
        route: 'coursera/b4b-sync',
        extra: { email, contentId: report.contentId },
      });
    }
  }

  // Rollups must key off portal user ids, not Coursera report emails.
  // Identity-mapped alt-emails are not `users.email`, so looking up by the
  // report address silently skipped MemberProgramProgress for the whole
  // mapped cohort (progress row existed, dashboard rollup did not).
  await updateRollups([...affectedUserIds]);

  const cacheEmails = new Set(Object.keys(result.byUser));
  if (affectedUserIds.size > 0) {
    const portalUsers = await prisma.user.findMany({
      where: { id: { in: [...affectedUserIds] } },
      select: { email: true },
      take: COURSERA_B4B_USER_LOOKUP_CAP,
    });
    for (const u of portalUsers) {
      if (u.email) cacheEmails.add(u.email.trim().toLowerCase());
    }
  }
  for (const emailKey of cacheEmails) {
    invalidateLearnerProgressCacheForEmail(emailKey);
  }

  return result;
}

/* ------------------------------------------------------------------ */
/*  Rollup rebuild                                                     */
/* ------------------------------------------------------------------ */

async function updateRollups(userIds: string[]) {
  if (userIds.length === 0) return;
  // Keep this server-only dependency behind the runtime boundary so the pure
  // mapping/merge helpers in this module remain executable under node:test.
  const { refreshMemberProgramProgressRollup } = await import(
    '@/lib/member/courseProgress'
  );
  const rows = await prisma.courseProgress.findMany({
    take: COURSERA_B4B_REPORT_CAP,
    where: { userId: { in: userIds }, user: { deletedAt: null } },
    select: { userId: true, programSlug: true },
    distinct: ['userId', 'programSlug'],
  });
  const pairs = Array.from(
    new Set(
      rows.map((row) =>
        `${row.userId}|${canonicalizeProgramSlug(row.programSlug)}`,
      ),
    ),
  );

  for (const pair of pairs) {
    const separator = pair.indexOf('|');
    const userId = pair.slice(0, separator);
    const programSlug = pair.slice(separator + 1);
    try {
      // The shared rollup helper reconciles against the validated syllabus,
      // so one completed row in a seven-course program is 1/7 rather than a
      // false 100% aggregate over only rows that happened to exist.
      await refreshMemberProgramProgressRollup(userId, programSlug);
    } catch (err) {
      captureApiError(err, {
        route: 'coursera/b4b-sync',
        extra: { step: 'member-program-rollup', userId, programSlug },
      });
    }
  }
}
