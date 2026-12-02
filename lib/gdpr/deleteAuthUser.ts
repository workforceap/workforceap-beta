import { getSupabaseAdmin } from '@/lib/supabase-admin';

type SupabaseAdminClient = ReturnType<typeof getSupabaseAdmin>;

/**
 * True only when Auth confirms it has no row for this id. Hard-erase treats
 * that as success so a retry can still remove the application row, so a
 * false positive here deletes the app row while the login survives — the
 * exact revival bug the erase route closes. A bare 404 (wrong base URL, a
 * proxy) or an unrelated "… not found" message is NOT confirmation: GoTrue
 * answers a missing user with code `user_not_found`, or 404 "User not found"
 * on older servers.
 */
export function isSupabaseAuthUserMissing(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { message?: unknown; status?: unknown; code?: unknown };
  if (record.code === 'user_not_found') return true;
  return (
    record.status === 404 &&
    typeof record.message === 'string' &&
    /\buser not found\b/i.test(record.message)
  );
}

export async function deleteSupabaseAuthUser(
  userId: string,
  supabaseAdmin?: SupabaseAdminClient,
) {
  try {
    const admin = supabaseAdmin ?? getSupabaseAdmin();
    return await admin.auth.admin.deleteUser(userId);
  } catch (error) {
    return { error };
  }
}

/**
 * Blocked-account constraint when the daily purge cannot prove Auth is gone.
 * Keep this string in sync with `cleanupDeletedAccounts` skip reporting.
 */
export const AUTH_IDENTITY_STILL_PRESENT = 'auth_identity_still_present';

export type AuthIdentityReleaseResult =
  | { ok: true }
  | { ok: false; constraint: typeof AUTH_IDENTITY_STILL_PRESENT };

/**
 * Release the login before the retention cron deletes the application row.
 *
 * `ensureAppUserProvisioned` treats a missing `users` row as eligible for
 * recreation. `isApplicationAccountAvailable` only denies a recorded
 * `deletedAt`. Purging the Prisma row while Auth still accepts the password
 * therefore resurrects the member on the next sign-in. Fail closed when Auth
 * cannot be confirmed missing: skip the purge and retry on a later run.
 */
export async function releaseAuthIdentityForAccountPurge(
  userId: string,
  supabaseAdmin?: SupabaseAdminClient,
): Promise<AuthIdentityReleaseResult> {
  try {
    const admin = supabaseAdmin ?? getSupabaseAdmin();
    const { data, error: lookupError } = await admin.auth.admin.getUserById(userId);
    if (lookupError) {
      if (isSupabaseAuthUserMissing(lookupError)) return { ok: true };
      return { ok: false, constraint: AUTH_IDENTITY_STILL_PRESENT };
    }
    if (!data.user) return { ok: true };

    const { error: deleteError } = await deleteSupabaseAuthUser(userId, admin);
    if (!deleteError || isSupabaseAuthUserMissing(deleteError)) return { ok: true };
    return { ok: false, constraint: AUTH_IDENTITY_STILL_PRESENT };
  } catch {
    return { ok: false, constraint: AUTH_IDENTITY_STILL_PRESENT };
  }
}
