import { notFound, redirect } from 'next/navigation';
import { getUser } from '@/lib/auth/server';
import { resolveAdminPageTenant } from '@/lib/tenant/adminPageScope';
import { prisma } from '@/lib/db/prisma';
import { withTenantScope, crossTenantOK } from '@/lib/tenant/withTenantScope';

/**
 * Resolve the member before any loading.tsx streams a 200. Denied or missing
 * records must be a real 404, not a not-found page with HTTP 200.
 */
export default async function AdminMemberRecordLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) {
  const user = await getUser();
  if (!user) redirect('/login?redirectTo=/admin/members');
  const scope = await resolveAdminPageTenant(user.id);
  if (!scope.ok) redirect('/dashboard');

  const { id } = await params;
  const member = scope.superAdmin
    ? await crossTenantOK(() => prisma.user.findFirst({
        where: { id },
        select: { id: true, deletedAt: true },
      }))
    : await withTenantScope(scope.orgId, (db) =>
        db.user.findFirst({
          where: { id },
          select: { id: true, deletedAt: true },
        }),
      );
  if (!member || member.deletedAt) notFound();

  return children;
}
