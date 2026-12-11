import { prisma } from '@/lib/db/prisma';
import { crossTenantOK } from '@/lib/tenant/withTenantScope';

/**
 * What POST /api/admin/members/create may do with the Auth identity after its
 * member transaction threw.
 *
 * - `continue`: this org already holds the member row, profile and enrollment
 *   for the id. The commit landed and only its acknowledgement was lost.
 * - `conflict`: someone else owns a User row for the id (another provisioner,
 *   another org, a staff account). Deleting the Auth user would lock them out.
 * - `unclaimed`: no User row exists. The route may delete Auth only when this
 *   request uniquely minted it via createUser. Invite success is not a mint.
 * - `lookup_failed`: ownership is unknown. Never delete on an unknown.
 */
export type FailedAdminMemberProvision = 'continue' | 'conflict' | 'unclaimed' | 'lookup_failed';

export async function classifyFailedAdminMemberProvision(
  authUserId: string,
  organizationId: string,
): Promise<FailedAdminMemberProvision> {
  try {
    // The id comes from Auth, not the actor's tenant: a row owned by another
    // org must still be seen, so this read is intentionally cross-tenant.
    const user = await crossTenantOK(() =>
      prisma.user.findUnique({ where: { id: authUserId }, select: { id: true, organizationId: true } }),
    );
    if (!user) return 'unclaimed';
    if (user.organizationId !== organizationId) return 'conflict';

    const [profile, enrollment] = await crossTenantOK(() =>
      Promise.all([
        prisma.profile.findUnique({ where: { userId: authUserId }, select: { role: true } }),
        prisma.courseEnrollment.findFirst({ where: { userId: authUserId, organizationId }, select: { id: true } }),
      ]),
    );
    return profile?.role === 'member' && enrollment ? 'continue' : 'conflict';
  } catch (error) {
    console.error('Admin create member ownership lookup failed:', error);
    return 'lookup_failed';
  }
}
