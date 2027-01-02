/**
 * WIOA monthly report generator.
 *
 * Computes active members, completers, placements, and average wage by program
 * for a given date range. Called by /api/cron/wioa-report and
 * /api/admin/reports/wioa/generate.
 */

import {
  WIOA_UNASSIGNED_PROGRAM_LABEL,
  WIOA_UNASSIGNED_PROGRAM_SLUG,
} from '@/emails/wioa-report';
import { canonicalizeProgramSlug } from '@/lib/content/programSlug';
import { prisma } from '@/lib/db/prisma';
import {
  countValidatedCompletersForPeriod,
  funderMemberWhere,
  verifiedPlacementWhere,
} from '@/lib/reporting/funderOutcomes';
import { crossTenantOK, withTenantScope } from '@/lib/tenant/withTenantScope';

export { WIOA_UNASSIGNED_PROGRAM_LABEL, WIOA_UNASSIGNED_PROGRAM_SLUG };

export type WioaReportProgram = {
  programSlug: string;
  activeMembers: number;
  completers: number;
  placements: number;
  avgWage: number | null;
};

export type WioaReport = {
  generatedAt: string;
  periodStart: string;
  periodEnd: string;
  totalActiveMembers: number;
  totalCompleters: number;
  /** Finished the program, but a required course has no completion date, so no month includes them. */
  undatedCompleters: number;
  totalPlacements: number;
  overallAvgWage: number | null;
  programs: WioaReportProgram[];
  rawJson: Record<string, unknown>;
};

/**
 * Resolve one canonical program bucket per active member so every member in the
 * headline count lands in exactly one row of the breakdown table (primary
 * `CourseEnrollment` first, then legacy `User.enrolledProgram`, then
 * `WIOA_UNASSIGNED_PROGRAM_SLUG`).
 */
export function resolveWioaMemberProgramSlug(member: {
  enrolledProgram?: string | null;
  courseEnrollments?: ReadonlyArray<{ programSlug?: string | null }>;
}): string {
  const enrollmentSlug = member.courseEnrollments
    ?.find((row) => Boolean(row.programSlug?.trim()))
    ?.programSlug?.trim();
  const raw = enrollmentSlug || member.enrolledProgram?.trim() || '';
  if (!raw) return WIOA_UNASSIGNED_PROGRAM_SLUG;
  const canonical = canonicalizeProgramSlug(raw).trim();
  return canonical || WIOA_UNASSIGNED_PROGRAM_SLUG;
}

function normalizePlacementProgramSlug(programSlug: string | null | undefined): string {
  const raw = programSlug?.trim() || '';
  if (!raw) return WIOA_UNASSIGNED_PROGRAM_SLUG;
  const canonical = canonicalizeProgramSlug(raw).trim();
  return canonical || WIOA_UNASSIGNED_PROGRAM_SLUG;
}

function compareWioaProgramSlugs(a: string, b: string): number {
  if (a === b) return 0;
  if (a === WIOA_UNASSIGNED_PROGRAM_SLUG) return 1;
  if (b === WIOA_UNASSIGNED_PROGRAM_SLUG) return -1;
  return a.localeCompare(b);
}

function getPreviousMonthRange(now = new Date()): { start: Date; end: Date } {
  const d = new Date(now.getFullYear(), now.getMonth(), 1);
  d.setMonth(d.getMonth() - 1);
  const start = new Date(d.getFullYear(), d.getMonth(), 1);
  const end = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);
  return { start, end };
}

export type WioaReportOptions = {
  /**
   * Restrict every figure to members of this organization. The admin
   * generate route always passes the actor's org; the monthly cron omits it
   * and reports platform-wide (members only either way).
   */
  organizationId?: string | null;
};

export async function generateWioaReport(
  period?: { start: Date; end: Date },
  options?: WioaReportOptions,
): Promise<WioaReport> {
  const { start, end } = period ?? getPreviousMonthRange();
  const dateRange = { gte: start, lte: end };
  const orgId = options?.organizationId ?? null;

  // Funder-facing figures: real members only (no staff, partner or fixture
  // accounts), inside the requested org when one is given. Delegated to the
  // shared `lib/reporting/funderOutcomes` definitions so WIOA, funder summary,
  // and board outcomes stay in lockstep.
  const userWhere = funderMemberWhere(orgId);

  // Single authoritative cohort for both headline `totalActiveMembers` and the
  // per-program `activeMembers` breakdown. Previously, the headline counted
  // `User.createdAt` while the breakdown grouped `CourseEnrollment.enrolledAt`,
  // causing members without a `CourseEnrollment` row (e.g. `/signup` or
  // migration-pending programs) to disappear from the table (21 headline vs 19
  // program rows in Dec 2026) and multi-enrollment users to double-count.
  const activeUsers = orgId
    ? await withTenantScope(orgId, (db) =>
        db.user.findMany({
          where: { ...userWhere, createdAt: dateRange },
          select: {
            id: true,
            enrolledProgram: true,
            courseEnrollments: {
              where: { organizationId: orgId },
              orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
              select: { programSlug: true },
            },
          },
        }),
      )
    : await crossTenantOK(() =>
        prisma.user.findMany({
          where: { ...userWhere, createdAt: dateRange },
          select: {
            id: true,
            enrolledProgram: true,
            courseEnrollments: {
              orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
              select: { programSlug: true },
            },
          },
        }),
      );

  const totalActiveMembers = activeUsers.length;
  const activeByProgramMap = new Map<string, number>();
  for (const member of activeUsers) {
    const slug = resolveWioaMemberProgramSlug(member);
    activeByProgramMap.set(slug, (activeByProgramMap.get(slug) ?? 0) + 1);
  }

  const {
    totalCompleters,
    byProgram: completersByProgramMap,
    undatedCompleters,
  } = await countValidatedCompletersForPeriod({
    organizationId: orgId,
    start,
    end,
  });

  // Only staff-verified placements count toward the reported totals — an
  // employer marking someone "hired" auto-creates an unverified record.
  const verifiedInRange = verifiedPlacementWhere({ start, end, organizationId: orgId });

  const totalPlacements = await prisma.placementRecord.count({
    where: verifiedInRange,
  });

  const overallAvgWageAgg = await prisma.placementRecord.aggregate({
    where: verifiedInRange,
    _avg: { salaryOffered: true },
  });
  const overallAvgWage = overallAvgWageAgg._avg.salaryOffered ?? null;

  // Placements by program in the period. `_count: { _all: true }` counts rows
  // even when `programSlug` is null (unlike `_count: { programSlug: true }`),
  // so every verified placement is accounted for under its canonical slug or
  // `WIOA_UNASSIGNED_PROGRAM_SLUG`.
  const placementsByProgram = await prisma.placementRecord.groupBy({
    by: ['programSlug'],
    where: verifiedInRange,
    _count: { _all: true, programSlug: true },
  });

  // Avg wage by program in the period
  const wageByProgram = await prisma.placementRecord.groupBy({
    by: ['programSlug'],
    where: verifiedInRange,
    _avg: { salaryOffered: true },
  });

  const placementsByProgramMap = new Map<string, number>();
  for (const row of placementsByProgram) {
    const countObj = row._count as { _all?: number; programSlug?: number } | undefined;
    const count = countObj?._all ?? countObj?.programSlug ?? 0;
    if (count <= 0) continue;
    const slug = normalizePlacementProgramSlug(row.programSlug);
    placementsByProgramMap.set(slug, (placementsByProgramMap.get(slug) ?? 0) + count);
  }

  const programSlugs = new Set<string>([
    ...activeByProgramMap.keys(),
    ...completersByProgramMap.keys(),
    ...placementsByProgramMap.keys(),
  ]);

  const programs: WioaReportProgram[] = Array.from(programSlugs)
    .sort(compareWioaProgramSlugs)
    .map((programSlug) => {
      const wageRow = wageByProgram.find(
        (w) => normalizePlacementProgramSlug(w.programSlug) === programSlug && w._avg?.salaryOffered != null,
      );
      return {
        programSlug,
        activeMembers: activeByProgramMap.get(programSlug) ?? 0,
        completers: completersByProgramMap.get(programSlug) ?? 0,
        placements: placementsByProgramMap.get(programSlug) ?? 0,
        avgWage: wageRow?._avg?.salaryOffered ?? null,
      };
    });

  const report: WioaReport = {
    generatedAt: new Date().toISOString(),
    periodStart: start.toISOString(),
    periodEnd: end.toISOString(),
    totalActiveMembers,
    totalCompleters,
    undatedCompleters,
    totalPlacements,
    overallAvgWage,
    programs,
    rawJson: {},
  };

  report.rawJson = JSON.parse(JSON.stringify(report));
  return report;
}
