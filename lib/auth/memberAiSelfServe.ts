import { getProfileRole, isSuperAdmin } from '@/lib/auth/roles';

/**
 * Who may run a member AI tool for themselves: a member, or a super admin.
 * That is the audience `getMemberDashboardAccess` lets into the member
 * dashboard, where the tools live. Employers, counselors and org admins may not.
 */
export async function canSelfServeMemberAi(userId: string): Promise<boolean> {
  if ((await getProfileRole(userId)) === 'member') return true;
  return isSuperAdmin(userId);
}
