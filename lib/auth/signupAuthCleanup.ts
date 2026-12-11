import { prisma } from '@/lib/db/prisma';
import { crossTenantOK } from '@/lib/tenant/withTenantScope';

/**
 * Public partner/employer signup creates Auth first, then a User row whose
 * primary key is that Auth id. Deleting Auth on any later DB error is unsafe:
 * a pooler drop after commit (2026-06-30 member-signup incident) or a
 * concurrent walk-in/admin provision can leave a live User row whose login
 * this request then destroys.
 */
export type FailedSignupProvision =
  | { kind: 'continue' }
  | { kind: 'conflict' }
  | { kind: 'unclaimed' }
  | { kind: 'lookup_failed' };

export type SignupOwnedRow = 'partner' | 'employer';

async function findUserRowForAuthId(authUserId: string) {
  return crossTenantOK(() =>
    prisma.user.findUnique({
      where: { id: authUserId },
      select: { id: true },
    }),
  );
}

async function findOwnedSignupRow(authUserId: string, owned: SignupOwnedRow) {
  switch (owned) {
    case 'partner':
      return prisma.partnerUser.findUnique({
        where: { userId: authUserId },
        select: { id: true },
      });
    case 'employer':
      return crossTenantOK(() =>
        prisma.employer.findUnique({
          where: { userId: authUserId },
          select: { id: true },
        }),
      );
    default: {
      const _exhaustive: never = owned;
      return _exhaustive;
    }
  }
}

export async function classifyFailedSignupProvision(
  authUserId: string,
  owned: SignupOwnedRow,
): Promise<FailedSignupProvision> {
  let userRow: { id: string } | null;
  try {
    userRow = await findUserRowForAuthId(authUserId);
  } catch (error) {
    console.error('[signupAuthCleanup] auth-id claim lookup failed', error);
    return { kind: 'lookup_failed' };
  }
  if (!userRow) return { kind: 'unclaimed' };

  try {
    const ownedRow = await findOwnedSignupRow(authUserId, owned);
    return ownedRow ? { kind: 'continue' } : { kind: 'conflict' };
  } catch (error) {
    console.error('[signupAuthCleanup] owned-row lookup failed', error);
    return { kind: 'lookup_failed' };
  }
}
