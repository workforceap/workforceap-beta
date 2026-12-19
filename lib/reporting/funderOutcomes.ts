import 'server-only';

import { Prisma } from '@prisma/client';
import { MEMBER_ONLY_WHERE } from '@/lib/admin/memberOnlyWhere';
import {
  summarizeRetentionOutcomes,
  type RetentionSummary,
} from '@/lib/analytics/retentionOutcome';
import { LEGACY_CURRICULUM_VERSION } from '@/lib/content/programCurriculumManifest';
import { canonicalizeProgramSlug } from '@/lib/content/programSlug';
import { prisma } from '@/lib/db/prisma';
import {
  getValidatedProgramCompletionSpec,
  hasValidatedProgramCompletion,
  type ValidatedProgramCompletionSpec,
} from '@/lib/reporting/programCompletion';
import { crossTenantOK, withTenantScope } from '@/lib/tenant/withTenantScope';

/**
 * Single source of truth for grant / funder outcome definitions across
 * `lib/cron/wioa-report.ts`, `lib/admin/funderProgramMetrics.ts`, and
 * `lib/admin/boardOutcomes.ts`.
 *
 * Canonical definitions (zero schema migrations):
 * - Member population: `deletedAt: null` + `MEMBER_ONLY_WHERE` (no staff,
 *   partner, admin, or fixture accounts).
 * - Program completion: `hasValidatedProgramCompletion(programSlug,
 *   curriculumVersion, memberProgramProgress)` — never a single completed
 *   course or a provider `averagePercent` rollup.
 * - Verified credential: distinct members with `UserCertification.status === 'approved'`
 *   (`CertStatus` enum in Prisma is `pending | approved | rejected`).
 * - Verified placement: `PlacementRecord.startDateVerified === true`.
 * - Retention: delegated to `summarizeRetentionOutcomes` (90d and 180d windows).
 * - Wage gain: follow-up annual wage minus placement annual wage (and optional
 *   pre-training wage if supplied by caller) across rows with positive values.
 */

export const VERIFIED_CERT_STATUS = 'approved' as const;

export type DatePeriod = {
  start?: Date | null;
  end?: Date | null;
};

export function funderMemberWhere(organizationId?: string | null) {
  return {
    deletedAt: null,
    ...MEMBER_ONLY_WHERE,
    ...(organizationId ? { organizationId } : {}),
  } as const;
}

export function verifiedPlacementWhere(args: {
  start?: Date | null;
  end?: Date | null;
  organizationId?: string | null;
}) {
  const placedAt =
    args.start || args.end
      ? {
          placedAt: {
            ...(args.start ? { gte: args.start } : {}),
            ...(args.end ? { lte: args.end } : {}),
          },
        }
      : {};
  return {
    ...placedAt,
    startDateVerified: true as const,
    user: funderMemberWhere(args.organizationId),
  };
}

export function isVerifiedStaffPlacement(
  record: { startDateVerified?: boolean | null } | null | undefined,
): boolean {
  return record?.startDateVerified === true;
}

export type WageRow = {
  preTrainingWage?: number | null;
  salaryOffered?: number | null;
  wageAtFollowUp?: number | null;
};

export type WageGainSummary = {
  placedCountWithWage: number;
  avgPlacementWage: number | null;
  followUpCountWithWage: number;
  avgFollowUpWage: number | null;
  avgWageGainAtFollowUp: number | null;
  wageGainSampleCount: number;
  avgPreToPostWageGain: number | null;
  preToPostSampleCount: number;
};

function positiveWage(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function roundedAverage(values: number[]): number | null {
  if (values.length === 0) return null;
  return Math.round(values.reduce((sum, n) => sum + n, 0) / values.length);
}

export function computeWageGainSummary(rows: ReadonlyArray<WageRow>): WageGainSummary {
  const placementWages: number[] = [];
  const followUpWages: number[] = [];
  const followUpGains: number[] = [];
  const preToPostGains: number[] = [];

  for (const row of rows) {
    const placed = positiveWage(row.salaryOffered);
    const followUp = positiveWage(row.wageAtFollowUp);
    const pre = positiveWage(row.preTrainingWage);
    if (placed !== null) placementWages.push(placed);
    if (followUp !== null) followUpWages.push(followUp);
    if (placed !== null && followUp !== null) followUpGains.push(followUp - placed);
    if (pre !== null && placed !== null) preToPostGains.push(placed - pre);
  }

  return {
    placedCountWithWage: placementWages.length,
    avgPlacementWage: roundedAverage(placementWages),
    followUpCountWithWage: followUpWages.length,
    avgFollowUpWage: roundedAverage(followUpWages),
    avgWageGainAtFollowUp: roundedAverage(followUpGains),
    wageGainSampleCount: followUpGains.length,
    avgPreToPostWageGain: roundedAverage(preToPostGains),
    preToPostSampleCount: preToPostGains.length,
  };
}

export type FunderMemberFixture = {
  id: string;
  programSlug: string | null;
  curriculumVersion: string | null;
  memberProgramProgress: ReadonlyArray<{ programSlug: string; coursesCompleted: number }>;
  certifications?: ReadonlyArray<{ status: string }>;
  placementRecord?: {
    startDateVerified?: boolean | null;
    salaryOffered?: number | null;
    wageAtFollowUp?: number | null;
    preTrainingWage?: number | null;
    retentionStatus?: string | null;
    retentionDecision?: string | null;
    programSlug?: string | null;
    placedAt?: Date | null;
  } | null;
};

export type FunderProgramOutcome = {
  programSlug: string;
  enrolled: number;
  completed: number;
  certified: number;
  placed: number;
  retention90d: RetentionSummary;
  retention180d: RetentionSummary;
  wage: WageGainSummary;
};

export type FunderOutcomeTotals = {
  enrolled: number;
  completed: number;
  certified: number;
  placed: number;
  retention90d: RetentionSummary;
  retention180d: RetentionSummary;
  wage: WageGainSummary;
  programs: FunderProgramOutcome[];
};

export function memberHasVerifiedCertification(
  certifications: ReadonlyArray<{ status: string }> | null | undefined,
): boolean {
  return Boolean(certifications?.some((c) => c.status === VERIFIED_CERT_STATUS));
}

export function memberHasValidatedCompletion(
  programSlug: string | null | undefined,
  curriculumVersion: string | null | undefined,
  progressRows: ReadonlyArray<{ programSlug: string; coursesCompleted: number }>,
): boolean {
  return hasValidatedProgramCompletion(programSlug, curriculumVersion, progressRows);
}

/**
 * Pure aggregation engine shared across WIOA monthly reports, funder program
 * summaries, and board outcome parity checks.
 */
export function aggregateFunderOutcomes(
  members: ReadonlyArray<FunderMemberFixture>,
  period?: DatePeriod,
): FunderOutcomeTotals {
  const inPeriod = (date: Date | null | undefined): boolean => {
    if (!period?.start && !period?.end) return true;
    if (!date) return false;
    if (period.start && date.getTime() < period.start.getTime()) return false;
    if (period.end && date.getTime() > period.end.getTime()) return false;
    return true;
  };

  let enrolled = 0;
  let completed = 0;
  let certified = 0;
  let placed = 0;
  const allPlacements: NonNullable<FunderMemberFixture['placementRecord']>[] = [];

  type Bucket = {
    enrolled: number;
    completed: number;
    certified: number;
    placed: number;
    placements: NonNullable<FunderMemberFixture['placementRecord']>[];
  };
  const byProgram = new Map<string, Bucket>();
  const ensureBucket = (slug: string): Bucket => {
    const canonical = canonicalizeProgramSlug(slug);
    let bucket = byProgram.get(canonical);
    if (!bucket) {
      bucket = { enrolled: 0, completed: 0, certified: 0, placed: 0, placements: [] };
      byProgram.set(canonical, bucket);
    }
    return bucket;
  };

  for (const member of members) {
    if (!member.programSlug) continue;
    const bucket = ensureBucket(member.programSlug);
    enrolled += 1;
    bucket.enrolled += 1;

    if (
      hasValidatedProgramCompletion(
        member.programSlug,
        member.curriculumVersion,
        member.memberProgramProgress,
      )
    ) {
      completed += 1;
      bucket.completed += 1;
    }

    if (memberHasVerifiedCertification(member.certifications)) {
      certified += 1;
      bucket.certified += 1;
    }

    const pr = member.placementRecord;
    if (isVerifiedStaffPlacement(pr) && pr && inPeriod(pr.placedAt)) {
      placed += 1;
      allPlacements.push(pr);
      const placementBucket = pr.programSlug ? ensureBucket(pr.programSlug) : bucket;
      placementBucket.placed += 1;
      placementBucket.placements.push(pr);
    }
  }

  const programs: FunderProgramOutcome[] = Array.from(byProgram.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([programSlug, b]) => ({
      programSlug,
      enrolled: b.enrolled,
      completed: b.completed,
      certified: b.certified,
      placed: b.placed,
      retention90d: summarizeRetentionOutcomes(b.placements, 90),
      retention180d: summarizeRetentionOutcomes(b.placements, 180),
      wage: computeWageGainSummary(b.placements),
    }));

  return {
    enrolled,
    completed,
    certified,
    placed,
    retention90d: summarizeRetentionOutcomes(allPlacements, 90),
    retention180d: summarizeRetentionOutcomes(allPlacements, 180),
    wage: computeWageGainSummary(allPlacements),
    programs,
  };
}

export type DatedCourseCompletion = {
  programSlug: string;
  completedAt: Date | null | undefined;
};

/**
 * Date a validated program completion from course-level `completedAt` stamps.
 * The Nth earliest dated completion (N = required course count) is when the
 * learner first reached Y. Rollup `lastUpdatedAt` is `@updatedAt` and moves
 * on every B4B/xAPI refresh, so it must not be used as a period boundary.
 */
export function programCompletionOccurredAt(
  spec: Pick<ValidatedProgramCompletionSpec, 'canonicalSlug' | 'totalCourses' | 'storageValues'>,
  completedRows: ReadonlyArray<DatedCourseCompletion>,
): Date | null {
  const allowed = new Set([
    spec.canonicalSlug,
    ...spec.storageValues,
    ...spec.storageValues.map((value) => canonicalizeProgramSlug(value)),
  ]);
  const dated = completedRows
    .filter((row) => allowed.has(row.programSlug) || allowed.has(canonicalizeProgramSlug(row.programSlug)))
    .map((row) => row.completedAt)
    .filter((value): value is Date => value instanceof Date && !Number.isNaN(value.getTime()))
    .sort((a, b) => a.getTime() - b.getTime());
  if (dated.length < spec.totalCourses) return null;
  return dated[spec.totalCourses - 1] ?? null;
}

function dateInPeriod(date: Date, period?: DatePeriod): boolean {
  if (!period?.start && !period?.end) return true;
  if (period.start && date.getTime() < period.start.getTime()) return false;
  if (period.end && date.getTime() > period.end.getTime()) return false;
  return true;
}

const COMPLETER_SELECT = {
  id: true,
  enrolledProgram: true,
  courseEnrollments: {
    select: { programSlug: true, curriculumVersion: true, isPrimary: true, enrolledAt: true },
    orderBy: [{ isPrimary: 'desc' as const }, { enrolledAt: 'desc' as const }],
  },
  memberProgramProgress: {
    select: { programSlug: true, coursesCompleted: true },
  },
  courseProgress: {
    where: { status: 'COMPLETED' as const },
    select: { programSlug: true, completedAt: true },
  },
} satisfies Prisma.UserSelect;

/**
 * Shared Prisma helper returning validated program completers (distinct
 * userIds per canonical program slug) for a period/org without hydrating
 * entire user rosters when callers only need counts.
 *
 * Period membership is the Nth course `completedAt`, not rollup
 * `lastUpdatedAt`. Coursera sync refreshes the rollup on already-complete
 * members and would otherwise recount them every month.
 */
export async function countValidatedCompletersForPeriod(args: {
  organizationId?: string | null;
  start?: Date | null;
  end?: Date | null;
}): Promise<{
  totalCompleters: number;
  byProgram: Map<string, number>;
}> {
  const userWhere = funderMemberWhere(args.organizationId);
  const period: DatePeriod | undefined =
    args.start || args.end ? { start: args.start, end: args.end } : undefined;
  const completedInPeriod: Prisma.CourseProgressWhereInput | undefined = period
    ? {
        status: 'COMPLETED',
        completedAt: {
          ...(args.start ? { gte: args.start } : {}),
          ...(args.end ? { lte: args.end } : {}),
        },
      }
    : undefined;

  const where: Prisma.UserWhereInput = {
    ...userWhere,
    ...(completedInPeriod
      ? { courseProgress: { some: completedInPeriod } }
      : { memberProgramProgress: { some: {} } }),
  };

  const rows = args.organizationId
    ? await withTenantScope(args.organizationId, (db) =>
        db.user.findMany({ where, select: COMPLETER_SELECT }),
      )
    : await crossTenantOK(() => prisma.user.findMany({ where, select: COMPLETER_SELECT }));

  const completedUserIds = new Set<string>();
  const byProgramSets = new Map<string, Set<string>>();

  for (const user of rows) {
    const assignment = user.courseEnrollments[0] ?? null;
    const programSlug = assignment?.programSlug ?? user.enrolledProgram ?? null;
    // CourseEnrollment is authoritative. Legacy members with only
    // User.enrolledProgram are frozen on legacy-v1, matching
    // validatedProgramAssignmentRowsSql.
    const curriculumVersion =
      assignment?.curriculumVersion ??
      (user.enrolledProgram ? LEGACY_CURRICULUM_VERSION : null);
    if (!programSlug || !curriculumVersion) continue;
    if (
      !hasValidatedProgramCompletion(
        programSlug,
        curriculumVersion,
        user.memberProgramProgress,
      )
    ) {
      continue;
    }
    if (period) {
      const spec = getValidatedProgramCompletionSpec(programSlug, curriculumVersion);
      if (!spec) continue;
      const occurredAt = programCompletionOccurredAt(spec, user.courseProgress ?? []);
      if (!occurredAt || !dateInPeriod(occurredAt, period)) continue;
    }
    completedUserIds.add(user.id);
    const canonical = canonicalizeProgramSlug(programSlug);
    let set = byProgramSets.get(canonical);
    if (!set) {
      set = new Set<string>();
      byProgramSets.set(canonical, set);
    }
    set.add(user.id);
  }

  const byProgram = new Map<string, number>();
  for (const [slug, set] of byProgramSets) byProgram.set(slug, set.size);

  return { totalCompleters: completedUserIds.size, byProgram };
}

export type { ValidatedProgramCompletionSpec };
