import { NextResponse } from 'next/server';
import { unstable_rethrow } from 'next/navigation';
import { createServerClient } from '@supabase/ssr';
import { normalizePostLoginRedirect, resolveRoleAwarePostLoginRedirect } from '@/lib/auth/postLoginRedirect';
import { getSupabaseCookieOptions, SESSION_ONLY_COOKIE } from '@/lib/supabaseCookieOptions';
import { checkAuthRateLimit, checkAuthIpRateLimit } from '@/lib/rate-limit';
import { prisma } from '@/lib/db/prisma';
import { cookies } from 'next/headers';
import { getAdminMfaTrustCookieName, verifyAdminMfaTrustToken } from '@/lib/auth/mfaTrust';
import { getClientIpFromRequest } from '@/lib/http/clientIp';
import { isStaffMfaEnforcementEnabled } from '@/lib/auth/mfaConfig';
import { getSupabaseEnv } from '@/lib/supabase/env';
import { logger } from '@/lib/observability/logger';
import { trackEvent } from '@/lib/events/track';
import { recordStaffSignIn } from '@/lib/auth/staffSignInRecords';
import { runAfterResponse } from '@/lib/observability/runAfterResponse';
import { isSupabaseAuthTokenCookieName } from '@/lib/auth/supabaseAuthCookie';

import { withAnonymousGuc } from '@/lib/db/withRequestGuc';
import { withDbRetry } from '@/lib/db/withDbRetry';

async function handleLogin(request: Request) {
  try {
    let body: { email?: string; password?: string; redirectTo?: string; rememberMe?: boolean };
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }

  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body?.password === 'string' ? body.password : '';
  const rememberMe = body?.rememberMe === true; // defaults to false
  const redirectTo = normalizePostLoginRedirect(
    typeof body?.redirectTo === 'string' ? body.redirectTo : undefined,
    '/dashboard'
  );

  if (!email || !password) {
    return NextResponse.json({ error: 'Email and password are required' }, { status: 400 });
  }

  // Rate limit by email AND independently by IP. The per-(ip,email) key
  // alone permits credential-stuffing - an attacker rotating emails on
  // one IP gets a fresh bucket per email. `checkAuthIpRateLimit` caps
  // the total auth attempts from any single IP regardless of which
  // email is being tried.
  const ip = getClientIpFromRequest(request);
  const rateLimitKey = `login:${ip}:${email.toLowerCase()}`;
  const [emailBucket, ipBucket] = await Promise.all([
    checkAuthRateLimit(rateLimitKey, request),
    checkAuthIpRateLimit(ip, request),
  ]);
  if (!emailBucket.success || !ipBucket.success) {
    return NextResponse.json(
      {
        error:
          'Too many login attempts from this network. Please wait a minute before trying again, or reset your password if you are locked out.',
      },
      { status: 429, headers: { 'Retry-After': '60' } }
    );
  }

  const cookieStore = await cookies();
  const cookieOpts = getSupabaseCookieOptions(!rememberMe); // sessionOnly = !rememberMe

  const { url: supabaseUrl, anonKey: supabaseAnonKey } = getSupabaseEnv();

  const supabase = createServerClient(
    supabaseUrl,
    supabaseAnonKey,
    {
      cookieOptions: cookieOpts,
      cookies: {
        getAll() { return cookieStore.getAll(); },
        setAll(cookiesToSet: { name: string; value: string; options?: Record<string, unknown> }[]) {
          cookiesToSet.forEach(({ name, value, options }) => {
            const opts = (options ?? {}) as Parameters<typeof cookieStore.set>[2];
            if (!rememberMe) {
              // Strip maxAge/expires so Supabase auth cookies stay session-only
              const { maxAge: _1, expires: _2, ...rest } = (opts ?? {}) as Record<string, unknown>;
              cookieStore.set(name, value, rest as Parameters<typeof cookieStore.set>[2]);
            } else {
              cookieStore.set(name, value, opts);
            }
          });
        },
      },
    }
  );
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });

  if (error) {
    const msg = error.message ?? '';
    const providerStatus = typeof (error as { status?: unknown }).status === 'number'
      ? (error as { status: number }).status
      : undefined;
    // Ops (9/5/26): every GoTrue failure used to collapse into "Incorrect
    // email or password", so an admin locked out by a Supabase-side rate limit
    // or an auth outage kept retrying passwords (and reset links) that were
    // never the problem. Keep the generic wording for a real credential miss
    // (no account enumeration), but say so when it is not the password.
    if (/email not confirmed/i.test(msg)) {
      return NextResponse.json(
        {
          error:
            "Your email hasn't been verified yet. Check your inbox for the verification link, or contact us at (512) 777-1808 for help.",
        },
        { status: 401 },
      );
    }
    if (/user.*disabled|account.*disabled|banned/i.test(msg)) {
      recordStaffSignIn({ email }, { kind: 'password_failed', reason: 'account_locked' }, request);
      return NextResponse.json(
        { error: "Your account isn't available. Contact us at (512) 777-1808 for help." },
        { status: 401 },
      );
    }
    if (providerStatus === 429 || /rate limit|too many requests/i.test(msg)) {
      return NextResponse.json(
        {
          error:
            'Too many sign-in attempts right now. Please wait a minute and try again. Your password has not been changed.',
        },
        { status: 429, headers: { 'Retry-After': '60' } },
      );
    }
    if (
      (providerStatus !== undefined && providerStatus >= 500) ||
      /unexpected_failure|database error|service unavailable|fetch failed|timed? ?out|network/i.test(msg)
    ) {
      logger.error('/auth/login: auth provider failure', { status: providerStatus, err: msg });
      return NextResponse.json(
        {
          error:
            'Sign-in is temporarily unavailable. Please try again in a few minutes. Your password has not been changed.',
        },
        { status: 503, headers: { 'Retry-After': '60' } },
      );
    }
    recordStaffSignIn({ email }, { kind: 'password_failed', reason: 'wrong_password' }, request);
    // Always return the same generic message for a credential miss to prevent
    // account enumeration; point at the reset flow so a user holding a stale
    // password stops retrying it.
    return NextResponse.json(
      {
        error:
          'Incorrect email or password. If you recently reset your password, use the newest one — or choose "Forgot password?" to set a new one.',
      },
      { status: 401 },
    );
  }

  if (!data.session) {
    return NextResponse.json({ error: 'Login failed. Please try again.' }, { status: 401 });
  }

  // Persist the session-only flag so middleware never upgrades the cookie lifetime
  if (!rememberMe) {
    cookieStore.set(SESSION_ONLY_COOKIE, '1', {
      path: '/',
      // This flag cookie itself has no maxAge so it is also session-only
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      httpOnly: true,
    });
  } else {
    // Clear the flag if the user previously had session-only and now chose to remember
    cookieStore.set(SESSION_ONLY_COOKIE, '', {
      path: '/',
      maxAge: 0,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      httpOnly: true,
    });
  }

  // Must run inside $transaction: since #1631 the Prisma middleware
  // fail-closes on queries under an active GUC context outside one.
  // Callback form — the array form returned results shifted by the injected
  // GUC query, so `const [profile] = ...` got the set_config result and
  // staff role resolution silently broke (MFA gate + role redirect).
  //
  // Wrapped in withDbRetry: Supabase Auth already succeeded above, so a
  // transient pooler blip here (P1017 / "can't reach database server") must
  // not turn a valid login into a 500. This is a read, so retrying is safe.
  // (2026-06-30 incident: an ~11-min pooler outage 500'd every login here.)
  const { profile, account } = await withDbRetry(() =>
    prisma.$transaction(async (tx) => {
      const account = await tx.user.findUnique({
        where: { id: data.user.id },
        select: { deletedAt: true },
      });
      const profile = await tx.profile.findUnique({
        where: { userId: data.user.id },
        select: { role: true },
      });
      return { profile, account };
    }),
  );

  // Auth retirement can fail after the application marks an account deleted.
  // Do not issue a portal login in that state, even with a valid old password.
  // A missing application row is different: signup reconciliation may create it.
  if (account?.deletedAt) {
    recordStaffSignIn({ userId: data.user.id }, { kind: 'password_failed', reason: 'account_locked' }, request);
    try {
      const result = await supabase.auth.signOut({ scope: 'local' });
      if (result?.error) logger.warn('login: deleted-account session revocation failed', { userId: data.user.id });
    } catch {
      logger.warn('login: deleted-account session revocation failed', { userId: data.user.id });
    }
    // Clear the new browser session even if Auth cannot revoke it remotely.
    const names = new Set([
      ...cookieStore.getAll().filter(({ name }) => isSupabaseAuthTokenCookieName(name)).map(({ name }) => name),
      SESSION_ONLY_COOKIE,
      getAdminMfaTrustCookieName(),
    ]);
    for (const name of names) cookieStore.set(name, '', { ...cookieOpts, path: '/', maxAge: 0 });
    return NextResponse.json(
      { error: "Your account isn't available. Contact us at (512) 777-1808 for help." },
      { status: 403, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const staffMfaEnabled = isStaffMfaEnforcementEnabled();
  const aalData = staffMfaEnabled
    ? (await supabase.auth.mfa.getAuthenticatorAssuranceLevel()).data
    : null;
  const needsMfa = staffMfaEnabled && aalData?.currentLevel === 'aal1' && aalData?.nextLevel === 'aal2';
  const isStaff = profile?.role === 'super_admin' || profile?.role === 'admin' || profile?.role === 'counselor';
  const roleAwareRedirect = resolveRoleAwarePostLoginRedirect(redirectTo, profile?.role);

  // If staff and no MFA enrolled yet, redirect to setup
  if (staffMfaEnabled && isStaff && !needsMfa) {
    const { data: factors } = await supabase.auth.mfa.listFactors();
    if (!factors?.totp?.length) {
      recordStaffSignIn({ userId: data.user.id }, { kind: 'password_accepted', next: 'setup' }, request);
      return NextResponse.json({ ok: true, mfaSetupRequired: true, redirectTo: `/setup-mfa?next=${encodeURIComponent(roleAwareRedirect)}` }, { headers: { 'Cache-Control': 'no-store' } });
    }
  }

  // If MFA required (staff with factor enrolled), tell client to verify
  if (staffMfaEnabled && needsMfa && isStaff) {
    const trustedDevice = await verifyAdminMfaTrustToken({
      token: cookieStore.get(getAdminMfaTrustCookieName())?.value,
      userId: data.user.id,
      userAgent: request.headers.get('user-agent'),
      ip: getClientIpFromRequest(request),
    });

    if (trustedDevice) {
      runAfterResponse('login:member_logged_in', () => trackEvent({
        userId: data.user.id,
        eventName: 'member_logged_in',
        metadata: { destination: roleAwareRedirect, remember_me: rememberMe, mfa_trusted: true },
        sourcePage: '/login',
      }));
      recordStaffSignIn({ userId: data.user.id }, { kind: 'signed_in', method: 'trusted_device' }, request);

      if (request.headers.get('x-wap-login-flow') === 'client') {
        return NextResponse.json({ ok: true, redirectTo: roleAwareRedirect, mfaTrusted: true }, { headers: { 'Cache-Control': 'no-store' } });
      }

      return NextResponse.redirect(new URL(roleAwareRedirect, request.url), 302);
    }

    recordStaffSignIn({ userId: data.user.id }, { kind: 'password_accepted', next: 'code' }, request);
    return NextResponse.json({ ok: true, mfaRequired: true, redirectTo: `/verify-mfa?next=${encodeURIComponent(roleAwareRedirect)}` }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const noStore = { 'Cache-Control': 'no-store' };
  runAfterResponse('login:member_logged_in', () => trackEvent({
    userId: data.user.id,
    eventName: 'member_logged_in',
    metadata: { destination: roleAwareRedirect, remember_me: rememberMe },
    sourcePage: '/login',
  }));
  recordStaffSignIn({ userId: data.user.id }, { kind: 'signed_in', method: 'password' }, request);

  await prisma.$transaction((tx) =>
    tx.user.update({
      where: { id: data.user.id },
      data: { lastLoginAt: new Date() },
    }),
  ).catch((err) => {
    logger.warn('Failed to update lastLoginAt', { userId: data.user.id, err });
  });

  if (request.headers.get('x-wap-login-flow') === 'client') {
    return NextResponse.json({ ok: true, redirectTo: roleAwareRedirect }, { headers: noStore });
  }

  return NextResponse.redirect(new URL(roleAwareRedirect, request.url), 302);

  } catch (error) {
    unstable_rethrow(error);
    logger.error('/auth/login error', { err: error });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export function POST(request: Request) {
  return withAnonymousGuc(() => handleLogin(request));
}
