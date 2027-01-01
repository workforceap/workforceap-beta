import type { Prisma } from '@prisma/client';
import { MEMBER_ONLY_WHERE } from '@/lib/admin/memberOnlyWhere';
import { ACTIVE_RISK_ALERT_STATUSES } from '@/lib/attention/loadFacts';
import { prisma } from '@/lib/db/prisma';
import {
  CONFIRMED_PROGRAM_ENROLLMENTS_SELECT,
  resolveConfirmedProgramAssignment,
} from '@/lib/member/confirmedProgramAssignment';
import type { AdminPageTenantOk } from '@/lib/tenant/adminPageScope';
import { crossTenantOK, withTenantScope } from '@/lib/tenant/withTenantScope';

export type AdminAttentionHeadlines = {
  enrolled: number;
  atRisk: number;
};

const PAGE_SIZE = 1000;

function rosterPage(cursor: string | undefined) {
  return {
    where: { deletedAt: null, ...MEMBER_ONLY_WHERE },
    select: {
      id: true,
      enrolledProgram: true,
      courseEnrollments: CONFIRMED_PROGRAM_ENROLLMENTS_SELECT,
      atRiskAlerts: {
        where: { status: { in: [...ACTIVE_RISK_ALERT_STATUSES] } },
        select: { id: true },
        take: 1,
      },
    },
    orderBy: { id: 'asc' },
    take: PAGE_SIZE,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  } satisfies Prisma.UserFindManyArgs;
}

/**
 * Active Students and at-risk counts over the whole member roster, for when
 * the roster is larger than the attention sample that feeds the work queue.
 *
 * Each member is judged by the attention model's own rules, so the tiles cannot
 * drift from the queue: enrolled means `resolveConfirmedProgramAssignment`
 * finds a program, and at risk means enrolled with an alert still owned by
 * someone. An org admin's count covers their organisation only; a super admin's
 * covers every organisation, like the queue itself.
 */
export async function countAdminAttentionHeadlines(scope: AdminPageTenantOk): Promise<AdminAttentionHeadlines> {
  let enrolled = 0;
  let atRisk = 0;
  let cursor: string | undefined;
  for (;;) {
    const args = rosterPage(cursor);
    const page = scope.superAdmin
      ? await crossTenantOK(() => prisma.user.findMany(args))
      : await withTenantScope(scope.orgId, (db) => db.user.findMany(args));
    for (const member of page) {
      if (resolveConfirmedProgramAssignment(member).programSlug === null) continue;
      enrolled += 1;
      if (member.atRiskAlerts.length > 0) atRisk += 1;
    }
    if (page.length < PAGE_SIZE) break;
    cursor = page[page.length - 1].id;
  }
  return { enrolled, atRisk };
}
