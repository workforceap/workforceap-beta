import { NextResponse } from 'next/server';
import { getProfileRole } from '@/lib/auth/roles';

/**
 * Member-only AI tools may be run by the member, or by staff acting on behalf
 * of an assigned member (`resolveActOnBehalf`). Self-serve use requires the
 * member role so employers and counselors cannot spend member quota.
 */
export async function denyUnlessMemberAiSelfServe(userId: string): Promise<NextResponse | null> {
  const role = await getProfileRole(userId);
  if (role !== 'member') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  return null;
}
