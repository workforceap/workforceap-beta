import { notFound, redirect } from 'next/navigation';
import { getUser } from '@/lib/auth/server';
import { isAdmin, isCounselor } from '@/lib/auth/roles';
import { assertStaffCanAccessMemberRecord } from '@/lib/counselor/staffMemberAccess';

/**
 * Run the staff access check in the layout so a denied record is a real 404
 * before `loading.tsx` streams a 200 shell.
 */
export default async function CounselorStudentRecordLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ memberId: string }>;
}) {
  const user = await getUser();
  if (!user) redirect('/login?redirectTo=/counselor/students');
  if (!(await isCounselor(user.id)) && !(await isAdmin(user.id))) redirect('/dashboard');

  const { memberId } = await params;
  if (!(await assertStaffCanAccessMemberRecord(user.id, memberId))) notFound();

  return children;
}
