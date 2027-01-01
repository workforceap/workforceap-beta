import { NextResponse } from 'next/server';
import { canSelfServeMemberAi } from '@/lib/auth/memberAiSelfServe';
import { isAdmin } from '@/lib/auth/roles';

/**
 * Member-only AI tools may be run by the member, or by staff acting on behalf
 * of an assigned member (`resolveActOnBehalf`). Self-serve use requires the
 * member role so employers and counselors cannot spend member quota. A super
 * admin may open the member dashboard, so may use the tools there.
 */
export async function denyUnlessMemberAiSelfServe(userId: string): Promise<NextResponse | null> {
  if (await canSelfServeMemberAi(userId)) return null;
  return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
}

/** For a member route that an admin screen also calls: the Add Member wizard uploads a resume through one. */
export async function denyUnlessMemberAiSelfServeOrAdmin(userId: string): Promise<NextResponse | null> {
  if (await isAdmin(userId)) return null;
  return denyUnlessMemberAiSelfServe(userId);
}
