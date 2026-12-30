import { redirect } from 'next/navigation';
import { getUser } from '@/lib/auth/server';
import { isAdmin, isSubgroupLeader } from '@/lib/auth/roles';

export default async function LeaderLayout({ children }: { children: React.ReactNode }) {
  const user = await getUser();
  if (!user) redirect('/login?redirectTo=/leader/dashboard');

  const [leader, admin] = await Promise.all([
    isSubgroupLeader(user.id),
    isAdmin(user.id),
  ]);
  if (!leader && !admin) redirect('/dashboard');

  return children;
}
