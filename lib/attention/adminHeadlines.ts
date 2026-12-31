import { MEMBER_ONLY_WHERE } from '@/lib/admin/memberOnlyWhere';
import { ACTIVE_RISK_ALERT_STATUSES } from '@/lib/attention/loadFacts';
import { prisma } from '@/lib/db/prisma';
import { withTenantScope, crossTenantOK } from '@/lib/tenant/withTenantScope';
import type { AdminPageTenantOk } from '@/lib/tenant/adminPageScope';

/** Members with a confirmed program, matching the attention model's enrolled rule. */
export const ADMIN_ENROLLED_MEMBER_WHERE = {
  OR: [
    { courseEnrollments: { some: { isPrimary: true } } },
    {
      courseEnrollments: { none: {} },
      enrolledProgram: { not: null },
    },
    {
      enrolledProgram: { not: null },
      courseEnrollments: { some: {} },
    },
  ],
};

export type AdminAttentionHeadlines = {
  enrolled: number;
  atRisk: number;
};

function enrolledWhere() {
  return { deletedAt: null, ...MEMBER_ONLY_WHERE, ...ADMIN_ENROLLED_MEMBER_WHERE };
}

/**
 * Org-wide Active Students and at-risk counts. These must not use the
 * 3,000-row attention sample that feeds the work queue.
 */
export async function countAdminAttentionHeadlines(scope: AdminPageTenantOk): Promise<AdminAttentionHeadlines> {
  const where = enrolledWhere();
  const atRiskWhere = {
    ...where,
    atRiskAlerts: { some: { status: { in: [...ACTIVE_RISK_ALERT_STATUSES] } } },
  };
  if (scope.superAdmin) {
    return crossTenantOK(async () => {
      const enrolled = await prisma.user.count({ where });
      const atRisk = await prisma.user.count({ where: atRiskWhere });
      return { enrolled, atRisk };
    });
  }
  return withTenantScope(scope.orgId, async (db) => {
    const enrolled = await db.user.count({ where });
    const atRisk = await db.user.count({ where: atRiskWhere });
    return { enrolled, atRisk };
  });
}
