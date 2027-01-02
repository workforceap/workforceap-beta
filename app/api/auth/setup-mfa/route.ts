import { NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { getSupabaseCookieOptions, mergeSupabaseAuthCookieWrite } from '@/lib/supabaseCookieOptions';
import { cookies } from 'next/headers';
import { isStaffMfaEnforcementEnabled } from '@/lib/auth/mfaConfig';
import { checkAuthRateLimit } from '@/lib/rate-limit';
import { getClientIpFromRequest } from '@/lib/http/clientIp';
import { apiError } from '@/lib/http/errorResponse';
import { getSupabaseEnv } from '@/lib/supabase/env';
import { readJsonObjectBody } from '@/lib/api/readJsonBody';
import { recordStaffSignIn } from '@/lib/auth/staffSignInRecords';

/**
 * POST /api/auth/setup-mfa
 * Enrolls a new TOTP factor for the current user.
 * Returns: { qr, secret, factorId } — client shows QR, user confirms with code.
 * 
 * PATCH /api/auth/setup-mfa
 * Confirms MFA enrollment with initial TOTP code.
 * Body: { factorId, code }
 */
export async function POST(request: Request) {
  try {
  const ip = getClientIpFromRequest(request);
  const { success: withinLimit } = await checkAuthRateLimit(`setup-mfa:${ip}`);
  if (!withinLimit) {
    return NextResponse.json(
      { error: 'Too many requests. Please try again later.' },
      { status: 429, headers: { 'Retry-After': '60' } }
    );
  }

  if (!isStaffMfaEnforcementEnabled()) {
    return NextResponse.json({ error: 'MFA setup is currently disabled.' }, { status: 404 });
  }

  const cookieStore = await cookies();
  const cookieOpts = getSupabaseCookieOptions(false);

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
            cookieStore.set(name, value, mergeSupabaseAuthCookieWrite(value, options) as Parameters<typeof cookieStore.set>[2]);
          });
        },
      },
    }
  );

  const { data: factorsData } = await supabase.auth.mfa.listFactors();
  if (factorsData?.totp?.length) {
    return NextResponse.json({ error: 'MFA already enrolled.' }, { status: 400 });
  }

  const { data, error } = await supabase.auth.mfa.enroll({
    factorType: 'totp',
    friendlyName: 'WorkforceAP Authenticator',
  });

  if (error || !data) {
    // Don't echo Supabase's raw error text — it leaks provider-specific
    // phrasing that can aid enumeration of factor state.
    return apiError(error ?? new Error('mfa.enroll returned no data'), {
      route: 'auth/setup-mfa',
      message: 'Failed to start MFA enrollment.',
    });
  }

  return NextResponse.json(
    { factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret, uri: data.totp.uri },
    { headers: { 'Cache-Control': 'no-store' } }
  );

  } catch (error) {
    console.error('/auth/setup-mfa error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}


export async function PATCH(request: Request) {
  try {
  const ip = getClientIpFromRequest(request);
  const { success: withinLimit } = await checkAuthRateLimit(`setup-mfa:${ip}`);
  if (!withinLimit) {
    return NextResponse.json(
      { error: 'Too many requests. Please try again later.' },
      { status: 429, headers: { 'Retry-After': '60' } }
    );
  }

  if (!isStaffMfaEnforcementEnabled()) {
    return NextResponse.json({ error: 'MFA setup is currently disabled.' }, { status: 404 });
  }

  // A body that is not a JSON object (bad JSON, `null`, an array) reads as
  // empty and falls through to the required-field check below.
  const body = (await readJsonObjectBody<{ factorId?: unknown; code?: unknown }>(request)) ?? {};
  const factorId = typeof body.factorId === 'string' ? body.factorId : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';

  if (!factorId || !code) {
    return NextResponse.json({ error: 'Factor ID and code are required.' }, { status: 400 });
  }

  const cookieStore = await cookies();
  const cookieOpts = getSupabaseCookieOptions(false);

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
            cookieStore.set(name, value, mergeSupabaseAuthCookieWrite(value, options) as Parameters<typeof cookieStore.set>[2]);
          });
        },
      },
    }
  );

  const { data: challengeData, error: challengeError } = await supabase.auth.mfa.challenge({ factorId });
  if (challengeError || !challengeData) {
    return NextResponse.json({ error: 'Failed to create challenge.' }, { status: 500 });
  }

  const { data: verifyData, error: verifyError } = await supabase.auth.mfa.verify({
    factorId,
    challengeId: challengeData.id,
    code,
  });

  if (verifyError) {
    return NextResponse.json({ error: 'Invalid code. Please try again.' }, { status: 401 });
  }

  const userId = verifyData?.user?.id;
  if (userId) recordStaffSignIn({ userId }, { kind: 'factor_enrolled' }, request);

  return NextResponse.json({ ok: true, message: 'MFA enabled successfully.' }, { headers: { 'Cache-Control': 'no-store' } });

  } catch (error) {
    console.error('/auth/setup-mfa error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

