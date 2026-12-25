import { memberOnlyEmailSql, memberOnlyRoleSql } from '@/lib/admin/memberOnlyWhere';
import type { FunderProgramSummaryRow } from '@/lib/admin/funderProgramSummaryCsv';
import { canonicalizeProgramSlug } from '@/lib/content/programSlug';
import { CONFIRMED_PROGRAM_ENROLLMENTS_SELECT, resolveConfirmedProgramAssignment } from '@/lib/member/confirmedProgramAssignment';
import { canonicalProgramSlugSql, confirmedCurrentProgramAssignmentsSql } from '@/lib/reporting/currentProgramAssignment';
import { Prisma } from '@prisma/client';
import { programDisplayTitle } from '@/lib/content/programTitle';

import { prisma } from '@/lib/db/prisma';
import { withTenantScope } from '@/lib/tenant/withTenantScope';
import { THRESHOLDS } from '@/lib/member/atRiskScoring';
import {
  aggregateFunderOutcomes,
  funderMemberWhere,
} from '@/lib/reporting/funderOutcomes';

const EXPORT_LIMIT = 10_000;

export type { FunderProgramSummaryRow } from '@/lib/admin/funderProgramSummaryCsv';

/**
 * Aggregates enrollment, engagement, completion, placement, and at-risk counts per
 * enrolled program for grant / funder reporting. Scoped to `orgId` (actor tenant).
 * Uses the same member-only filter as cohort exports (`MEMBER_ONLY_WHERE`).
 */
export async function getFunderProgramSummaryRows(orgId: string): Promise<{
  rows: FunderProgramSummaryRow[];
  truncated: boolean;
}> {
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  // Resolve eligibility before the export bound; cleared history cannot crowd
  // actual current assignments out of the capped report.
  const eligible = await prisma.$queryRaw<Array<{ id: string }>>`
    WITH current_assignments AS (${confirmedCurrentProgramAssignmentsSql()})
    SELECT u.id FROM users u JOIN current_assignments ca ON ca.user_id = u.id
    WHERE u.organization_id = ${orgId} AND u.deleted_at IS NULL
      AND ${memberOnlyRoleSql('u')} AND ${memberOnlyEmailSql('u')}
    ORDER BY ca.enrolled_at DESC NULLS LAST, u.id ASC LIMIT ${EXPORT_LIMIT + 1}
  `;
  const [users, activeRows, atRiskByProgramRows] = await Promise.all([
    withTenantScope(orgId, (db) =>
      db.user.findMany({
        where: {
          ...funderMemberWhere(orgId),
          id: { in: eligible.slice(0, EXPORT_LIMIT).map((row) => row.id) },
        },
        orderBy: { enrolledAt: 'desc' },
        take: EXPORT_LIMIT,
        select: {
          id: true,
          enrolledProgram: true,
          courseEnrollments: CONFIRMED_PROGRAM_ENROLLMENTS_SELECT,
          memberProgramProgress: {
            select: { programSlug: true, coursesCompleted: true },
          },
          placementRecord: { select: { id: true, startDateVerified: true } },
        },
      }),
    ),
    prisma.$queryRaw<Array<{ user_id: string }>>`
      SELECT DISTINCT me.user_id
      FROM member_events me
      INNER JOIN users u ON u.id = me.user_id AND u.organization_id = ${orgId}
      WHERE me.created_at >= ${thirtyDaysAgo}
    `,
    prisma.$queryRaw<Array<{ slug: string | null; cnt: number }>>`
      WITH current_assignments AS (${confirmedCurrentProgramAssignmentsSql()})
      SELECT ${canonicalProgramSlugSql(Prisma.sql`ca.program_slug`)} AS slug, COUNT(DISTINCT a.user_id)::int AS cnt
      FROM at_risk_alerts a
      INNER JOIN users u ON u.id = a.user_id AND u.organization_id = ${orgId}
      JOIN current_assignments ca ON ca.user_id = u.id
      WHERE a.status IN ('open', 'acknowledged')
        AND ${memberOnlyRoleSql('u')}
        AND a.score >= ${THRESHOLDS.HIGH}
        AND u.deleted_at IS NULL
        AND ${memberOnlyEmailSql('u')}
      GROUP BY 1
    `,
  ]);

  const active30dSet = new Set(activeRows.map((r) => r.user_id));

  const atRiskByProgram = new Map<string, number>();
  for (const row of atRiskByProgramRows) {
    if (!row.slug) continue;
    atRiskByProgram.set(row.slug, row.cnt);
  }

  const activeBySlug = new Map<string, number>();
  const fixtures = users.flatMap((u) => {
    const assignment = resolveConfirmedProgramAssignment(u);
    if (!assignment.programSlug) return [];
    const slug = canonicalizeProgramSlug(assignment.programSlug);
    if (active30dSet.has(u.id)) {
      activeBySlug.set(slug, (activeBySlug.get(slug) ?? 0) + 1);
    }
    return [{
      id: u.id,
      programSlug: assignment.programSlug,
      curriculumVersion: assignment.curriculumVersion,
      memberProgramProgress: u.memberProgramProgress,
      placementRecord: u.placementRecord,
    }];
  });

  const shared = aggregateFunderOutcomes(fixtures);

  const rows: FunderProgramSummaryRow[] = shared.programs
    .sort((a, b) => programDisplayTitle(a.programSlug).localeCompare(programDisplayTitle(b.programSlug)))
    .map((p) => {
      const atRisk = atRiskByProgram.get(p.programSlug) ?? 0;
      const completionPct = p.enrolled > 0 ? Math.round((p.completed / p.enrolled) * 100) : 0;
      const placementPct = p.enrolled > 0 ? Math.round((p.placed / p.enrolled) * 100) : 0;
      return {
        programSlug: p.programSlug,
        programTitle: programDisplayTitle(p.programSlug),
        totalEnrolled: p.enrolled,
        activeLast30d: activeBySlug.get(p.programSlug) ?? 0,
        completed: p.completed,
        placed: p.placed,
        atRisk,
        completionPct,
        placementPct,
      };
    });

  return {
    rows,
    truncated: eligible.length > EXPORT_LIMIT,
  };
}
