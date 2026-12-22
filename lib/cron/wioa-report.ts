/**
 * WIOA monthly report generator.
 *
 * Computes active members, completers, placements, and average wage by program
 * for a given date range. Called by /api/cron/wioa-report and
 * /api/admin/reports/wioa/generate.
 */

import { canonicalizeProgramSlug } from '@/lib/content/programSlug';
import { prisma } from '@/lib/db/prisma';
import {
  countValidatedCompletersForPeriod,
  funderMemberWhere,
  verifiedPlacementWhere,
} from '@/lib/reporting/funderOutcomes';
import { crossTenantOK, withTenantScope } from '@/lib/tenant/withTenantScope';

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

  const totalActiveMembers = orgId
    ? await withTenantScope(orgId, (db) => db.user.count({ where: { ...userWhere, createdAt: dateRange } }))
    : await crossTenantOK(() => prisma.user.count({ where: { ...userWhere, createdAt: dateRange } }));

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

  // Enrollments by program in the period
  const enrollmentsByProgram = orgId
    ? await withTenantScope(orgId, (db) =>
        db.courseEnrollment.groupBy({
          by: ['programSlug'],
          where: { enrolledAt: dateRange, organizationId: orgId, user: userWhere },
          _count: { programSlug: true },
        }),
      )
    : await crossTenantOK(() =>
        prisma.courseEnrollment.groupBy({
          by: ['programSlug'],
          where: { enrolledAt: dateRange, user: userWhere },
          _count: { programSlug: true },
        }),
      );

  // Placements by program in the period
  const placementsByProgram = await prisma.placementRecord.groupBy({
    by: ['programSlug'],
    where: verifiedInRange,
    _count: { programSlug: true },
  });

  // Avg wage by program in the period
  const wageByProgram = await prisma.placementRecord.groupBy({
    by: ['programSlug'],
    where: verifiedInRange,
    _avg: { salaryOffered: true },
  });

  const programSlugs = new Set([
    ...enrollmentsByProgram.map((e) => canonicalizeProgramSlug(e.programSlug)),
    ...completersByProgramMap.keys(),
    ...placementsByProgram.map((p) => (p.programSlug ? canonicalizeProgramSlug(p.programSlug) : '')).filter(Boolean),
  ]);

  const programs: WioaReportProgram[] = Array.from(programSlugs)
    .filter((s): s is string => Boolean(s))
    .sort()
    .map((programSlug) => {
      const enrolledCount = enrollmentsByProgram
        .filter((e) => canonicalizeProgramSlug(e.programSlug) === programSlug)
        .reduce((sum, e) => sum + ((e._count as { programSlug?: number } | undefined)?.programSlug ?? 0), 0);
      const placedRows = placementsByProgram.filter(
        (p) => p.programSlug && canonicalizeProgramSlug(p.programSlug) === programSlug,
      );
      const placedCount = placedRows.reduce(
        (sum, p) => sum + ((p._count as { programSlug?: number } | undefined)?.programSlug ?? 0),
        0,
      );
      const wageRow = wageByProgram.find(
        (w) => w.programSlug && canonicalizeProgramSlug(w.programSlug) === programSlug,
      );
      return {
        programSlug,
        activeMembers: enrolledCount,
        completers: completersByProgramMap.get(programSlug) ?? 0,
        placements: placedCount,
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
