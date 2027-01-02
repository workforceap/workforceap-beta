import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Each outcome of the sign-in, code and enrollment routes, and what it records. */

vi.mock('@/lib/auth/staffSignInRecords', () => ({ recordStaffSignIn: vi.fn() }));
vi.mock('@supabase/ssr', () => ({ createServerClient: vi.fn() }));
vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({ getAll: () => [], get: () => undefined, set: vi.fn() })),
  headers: vi.fn(async () => new Headers()),
}));
vi.mock('@/lib/supabase/env', () => ({ getSupabaseEnv: () => ({ url: 'http://localhost', anonKey: 'anon' }) }));
vi.mock('@/lib/rate-limit', () => ({
  checkAuthRateLimit: vi.fn(async () => ({ success: true })),
  checkAuthIpRateLimit: vi.fn(async () => ({ success: true })),
  checkVerifyMfaRateLimit: vi.fn(async () => ({ success: true })),
}));
vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(async () => ({ userId: null, orgId: null, role: 'anonymous' })),
}));
vi.mock('@/lib/auth/mfaConfig', () => ({ isStaffMfaEnforcementEnabled: () => true }));
vi.mock('@/lib/auth/mfaTrust', () => ({
  getAdminMfaTrustCookieName: () => 'wa_admin_mfa_trust',
  getAdminMfaTrustCookieOptions: () => ({}),
  issueAdminMfaTrustToken: vi.fn(async () => 'token'),
  verifyAdminMfaTrustToken: vi.fn(async () => false),
}));
vi.mock('@/lib/events/track', () => ({ trackEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/events/emailVerified', () => ({ emitEmailVerifiedFromCallback: vi.fn(async () => {}) }));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: vi.fn(), captureApiResponseError: vi.fn() }));
vi.mock('@/lib/db/prisma', () => {
  const tx = {
    user: { findUnique: vi.fn(async (): Promise<unknown> => null), update: vi.fn(async () => ({})) },
    profile: { findUnique: vi.fn(async (): Promise<unknown> => ({ role: 'counselor' })) },
  };
  return { prisma: { ...tx, $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)) } };
});

import { createServerClient } from '@supabase/ssr';
import { NextRequest } from 'next/server';
import { POST as login } from '@/app/api/auth/login/route';
import { PATCH as confirmFactor } from '@/app/api/auth/setup-mfa/route';
import { POST as verifyCode } from '@/app/api/auth/verify-mfa/route';
import { GET as openLink } from '@/app/auth/callback/route';
import { verifyAdminMfaTrustToken } from '@/lib/auth/mfaTrust';
import { recordStaffSignIn } from '@/lib/auth/staffSignInRecords';
import { prisma } from '@/lib/db/prisma';

type Auth = Record<string, unknown> & { mfa?: Record<string, unknown> };

function mockAuth({ mfa, ...auth }: Auth) {
  vi.mocked(createServerClient).mockReturnValue({
    auth: {
      signInWithPassword: async () => ({ data: { session: {}, user: { id: 'staff-1' } }, error: null }),
      signOut: async () => ({ error: null }),
      getUser: async () => ({ data: { user: { id: 'staff-1' } } }),
      ...auth,
      mfa: {
        getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: 'aal1', nextLevel: 'aal2' }, error: null }),
        listFactors: async () => ({ data: { totp: [{ id: 'factor-1' }] }, error: null }),
        challenge: async () => ({ data: { id: 'challenge-1' }, error: null }),
        verify: async () => ({ data: { user: { id: 'staff-1' } }, error: null }),
        ...mfa,
      },
    },
  } as never);
}

const post = (body: unknown) =>
  new Request('http://localhost/api/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wap-login-flow': 'client' },
    body: JSON.stringify(body),
  });
const signIn = () => login(post({ email: 'casey@example.org', password: 'secret123' }));
const recorded = () => vi.mocked(recordStaffSignIn).mock.calls.map(([subject, event]) => [subject, event]);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(verifyAdminMfaTrustToken).mockResolvedValue(false);
  vi.mocked(prisma.user.findUnique).mockResolvedValue(null);
  mockAuth({});
});

describe('sign-in', () => {
  const failWith = (message: string, status?: number) =>
    mockAuth({ signInWithPassword: async () => ({ data: {}, error: { message, status } }) });

  it('records a wrong password by the address that was tried', async () => {
    failWith('Invalid login credentials', 400);
    expect((await signIn()).status).toBe(401);
    expect(recorded()).toEqual([[{ email: 'casey@example.org' }, { kind: 'password_failed', reason: 'wrong_password' }]]);
  });

  it('records an attempt on an account locked at the provider', async () => {
    failWith('User is banned', 400);
    expect((await signIn()).status).toBe(401);
    expect(recorded()).toEqual([[{ email: 'casey@example.org' }, { kind: 'password_failed', reason: 'account_locked' }]]);
  });

  it('records an attempt on an account locked in the app', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ deletedAt: new Date() } as never);
    expect((await signIn()).status).toBe(403);
    expect(recorded()).toEqual([[{ userId: 'staff-1' }, { kind: 'password_failed', reason: 'account_locked' }]]);
  });

  it.each([['rate limit exceeded', 429], ['unexpected_failure', 500]])('does not count %s as a failed attempt', async (message, status) => {
    failWith(message, status);
    await signIn();
    expect(recorded()).toEqual([]);
  });

  it('records a correct password that still needs a code or setup', async () => {
    await signIn();
    mockAuth({ mfa: { listFactors: async () => ({ data: { totp: [] } }), getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: 'aal1', nextLevel: 'aal1' } }) } });
    await signIn();
    expect(recorded()).toEqual([
      [{ userId: 'staff-1' }, { kind: 'password_accepted', next: 'code' }],
      [{ userId: 'staff-1' }, { kind: 'password_accepted', next: 'setup' }],
    ]);
  });

  it('records a sign-in from a trusted device', async () => {
    vi.mocked(verifyAdminMfaTrustToken).mockResolvedValue(true);
    expect((await signIn()).status).toBe(200);
    expect(recorded()).toEqual([[{ userId: 'staff-1' }, { kind: 'signed_in', method: 'trusted_device' }]]);
  });
});

describe('sign-in code', () => {
  it('records a correct code as a sign-in', async () => {
    expect((await verifyCode(post({ code: '123456' }))).status).toBe(200);
    expect(recorded()).toEqual([[{ userId: 'staff-1' }, { kind: 'signed_in', method: 'code' }]]);
  });

  it('records a wrong code against the account that passed the password step', async () => {
    mockAuth({ mfa: { verify: async () => ({ data: null, error: { message: 'Invalid TOTP code entered', status: 422 } }) } });
    expect((await verifyCode(post({ code: '000000' }))).status).toBe(401);
    const [[subject, event]] = recorded();
    expect(event).toEqual({ kind: 'code_failed' });
    // Looked up after the response, so a wrong code is answered as fast as before.
    expect(await (subject as () => Promise<unknown>)()).toEqual({ userId: 'staff-1' });
  });

  it('does not count a provider outage', async () => {
    mockAuth({ mfa: { verify: async () => ({ data: null, error: { message: 'down', status: 503 } }) } });
    expect((await verifyCode(post({ code: '000000' }))).status).toBe(401);
    expect(recorded()).toEqual([]);
  });
});

describe('emailed link', () => {
  it('records the account that was signed in, and nothing for a bad link', async () => {
    mockAuth({ exchangeCodeForSession: async () => ({ error: { message: 'expired' } }) });
    await openLink(new NextRequest('http://localhost/auth/callback?code=old'));
    expect(recorded()).toEqual([]);

    mockAuth({ exchangeCodeForSession: async () => ({ error: null }) });
    await openLink(new NextRequest('http://localhost/auth/callback?code=good'));
    expect(recorded()).toEqual([[{ userId: 'staff-1' }, { kind: 'link_used' }]]);
  });
});

describe('second factor setup', () => {
  it('records a new factor only once its code is accepted', async () => {
    mockAuth({ mfa: { verify: async () => ({ data: null, error: { message: 'Invalid TOTP code entered', status: 422 } }) } });
    expect((await confirmFactor(post({ factorId: 'factor-1', code: '000000' }))).status).toBe(401);
    expect(recorded()).toEqual([]);

    mockAuth({});
    expect((await confirmFactor(post({ factorId: 'factor-1', code: '123456' }))).status).toBe(200);
    expect(recorded()).toEqual([[{ userId: 'staff-1' }, { kind: 'factor_enrolled' }]]);
  });
});
