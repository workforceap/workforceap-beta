// @vitest-environment node
/**
 * /api/staff/* (lab-review queue and grading) is staff-only. Middleware must
 * return anonymous JSON 401s and hold it to the same AAL2 / trusted-device
 * gate as /api/counselor: an AAL1 staff session must not grade lab evidence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ user: vi.fn(), session: vi.fn(), assurance: vi.fn(), trust: vi.fn() }));
vi.mock('@supabase/ssr', () => ({ createServerClient: () => ({ auth: {
  getUser: mocks.user, getSession: mocks.session, mfa: { getAuthenticatorAssuranceLevel: mocks.assurance },
} }) }));
vi.mock('@/lib/auth/mfaTrust', () => ({ getAdminMfaTrustCookieName: () => 'wa_admin_mfa_trust', verifyAdminMfaTrustToken: mocks.trust }));
vi.mock('@/lib/db/prisma', () => ({ prisma: {} }));
vi.mock('@/lib/observability/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';

const SUBMISSION = '00000000-0000-4000-8000-000000000001';
const PATHS = ['/api/staff', '/api/staff/lab-reviews', `/api/staff/lab-reviews/${SUBMISSION}`];
const request = (path: string, method = 'GET', cookie?: string) => new NextRequest(`https://www.workforceap.org${path}`, {
  method, headers: { host: 'www.workforceap.org', ...(cookie ? { cookie } : {}) },
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.supabase.co');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'synthetic-not-a-key');
  vi.stubEnv('STAFF_MFA_ENFORCEMENT', '1');
  mocks.user.mockResolvedValue({ data: { user: { id: 'synthetic-staff' } }, error: null });
  mocks.assurance.mockResolvedValue({ data: { currentLevel: 'aal1', nextLevel: 'aal2' }, error: null });
  mocks.trust.mockResolvedValue(false);
});
afterEach(() => vi.unstubAllEnvs());

describe('/api/staff middleware boundary', () => {
  it.each(PATHS)('returns anonymous JSON 401 for %s via verified getUser', async (path) => {
    mocks.user.mockResolvedValue({ data: { user: null }, error: null });
    const response = await middleware(request(path));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(mocks.session).not.toHaveBeenCalled();
    expect(mocks.assurance).not.toHaveBeenCalled();
  });

  it.each(PATHS)('returns 403 MFA_REQUIRED for an enrolled AAL1 session on %s', async (path) => {
    const response = await middleware(request(path, path.endsWith(SUBMISSION) ? 'POST' : 'GET'));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('returns 403 MFA_SETUP_REQUIRED when the AAL1 staff session has no factor', async () => {
    mocks.assurance.mockResolvedValue({ data: { currentLevel: 'aal1', nextLevel: 'aal1' }, error: null });
    const response = await middleware(request('/api/staff/lab-reviews'));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'MFA_SETUP_REQUIRED' });
    expect(mocks.trust).not.toHaveBeenCalled();
  });

  it('allows AAL2 and an enrolled AAL1 session with a valid trusted-device cookie', async () => {
    mocks.assurance.mockResolvedValue({ data: { currentLevel: 'aal2', nextLevel: 'aal2' }, error: null });
    expect((await middleware(request('/api/staff/lab-reviews'))).status).toBe(200);

    mocks.assurance.mockResolvedValue({ data: { currentLevel: 'aal1', nextLevel: 'aal2' }, error: null });
    mocks.trust.mockResolvedValue(true);
    const response = await middleware(request(`/api/staff/lab-reviews/${SUBMISSION}`, 'POST', 'wa_admin_mfa_trust=synthetic'));
    expect(response.status).toBe(200);
    expect(mocks.trust).toHaveBeenCalledWith(expect.objectContaining({ token: 'synthetic', userId: 'synthetic-staff' }));
  });

  it('fails closed with 503 when assurance cannot be read', async () => {
    mocks.assurance.mockRejectedValue(new Error('unavailable'));
    expect((await middleware(request('/api/staff/lab-reviews'))).status).toBe(503);
    mocks.assurance.mockResolvedValue({ data: null, error: { message: 'down' } });
    expect((await middleware(request(`/api/staff/lab-reviews/${SUBMISSION}`, 'POST'))).status).toBe(503);
  });

  it('does not gate a lookalike prefix', async () => {
    const response = await middleware(request('/api/staffing'));
    expect(mocks.assurance).not.toHaveBeenCalled();
    expect(response.status).not.toBe(403);
  });
});
