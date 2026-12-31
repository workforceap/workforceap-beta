/**
 * Shared cookie options for Supabase SSR clients (middleware + server).
 * `secure` in production prevents session cookies from being sent over plain HTTP.
 *
 * When `sessionOnly` is true, `maxAge` is omitted so the browser discards the
 * auth cookie when the tab/window is closed — honouring "do not remember me".
 *
 * HttpOnly is intentionally unset: the browser Supabase clients
 * (`lib/auth/client.ts`, `lib/supabase/browser.ts`) read the auth cookie for
 * password reset, realtime messaging, and direct storage uploads. Making the
 * cookie HttpOnly would break those flows. `@supabase/ssr` also overwrites
 * `maxAge` with a 400-day default, so every `setAll` must re-apply these
 * options via {@link mergeSupabaseAuthCookieWrite}.
 */
export const SESSION_ONLY_COOKIE = 'wa_session_only';
export const SESSION_ONLY_MAX_AGE = 60 * 60 * 24 * 7; // 7 days (matches auth session)

export type SupabaseCookieWriteOptions = {
  path?: string;
  maxAge?: number;
  expires?: Date;
  secure?: boolean;
  sameSite?: 'lax' | 'strict' | 'none';
  httpOnly?: boolean;
  domain?: string;
};

export function getSupabaseCookieOptions(sessionOnly = false) {
  return {
    path: '/' as const,
    ...(sessionOnly ? {} : { maxAge: SESSION_ONLY_MAX_AGE }),
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
  };
}

function isCookieClear(value: string, incoming: Record<string, unknown> | undefined): boolean {
  if (value === '') return true;
  if (!incoming) return false;
  return incoming.maxAge === 0 || incoming.maxAge === '0';
}

/**
 * Re-apply the intended auth-cookie lifetime on every write. Cookie clears
 * (`maxAge: 0` or empty value) keep `maxAge: 0` so logout still works.
 */
export function mergeSupabaseAuthCookieWrite(
  value: string,
  incoming: Record<string, unknown> | undefined,
  sessionOnly = false,
): SupabaseCookieWriteOptions {
  const base = getSupabaseCookieOptions(sessionOnly);
  if (isCookieClear(value, incoming)) {
    return { ...base, maxAge: 0 };
  }
  if (sessionOnly) {
    const { maxAge: _maxAge, expires: _expires, ...rest } = {
      ...(incoming ?? {}),
      ...base,
    } as SupabaseCookieWriteOptions;
    return rest;
  }
  return {
    ...(incoming ?? {}),
    ...base,
    maxAge: SESSION_ONLY_MAX_AGE,
  };
}
