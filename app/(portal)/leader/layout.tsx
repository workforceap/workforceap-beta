import { redirect } from 'next/navigation';
import { getUser } from '@/lib/auth/server';
import { isAdmin, isChapterLeader, isSubgroupLeader } from '@/lib/auth/roles';

export default async function LeaderLayout({ children }: { children: React.ReactNode }) {
  const user = await getUser();
  if (!user) redirect('/login?redirectTo=/leader/dashboard');

  // The dashboard lists the chapters this user leads, so chapter leaders are its audience.
  const [chapterLeader, subgroupLeader, admin] = await Promise.all([
    isChapterLeader(user.id),
    isSubgroupLeader(user.id),
    isAdmin(user.id),
  ]);
  if (!chapterLeader && !subgroupLeader && !admin) redirect('/dashboard');

  return children;
}
