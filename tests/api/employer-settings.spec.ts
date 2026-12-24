// @vitest-environment node
/**
 * PATCH /api/employer/settings writes the caller employer row only.
 * Unsigned is 401 before the employer lookup. A non-employer is 403 before
 * parse. companyWebsite must be http(s); javascript: is 400. logoUrl
 * currently still accepts javascript: (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getEmployerForUser: vi.fn(),
  update: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
  resolveSupabasePublicAssetUrl: vi.fn((bucket: string, path: string | null) =>
    path ? `https://cdn.example.test/${bucket}/${path}` : null,
  ),
}));

vi.mock('next/server', () => {
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextResponse: MockNextResponse };
});

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  getEmployerForUser: h.getEmployerForUser,
}));

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
}));

vi.mock('@/lib/storage/publicAssetUrl', () => ({
  resolveSupabasePublicAssetUrl: h.resolveSupabasePublicAssetUrl,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    employer: { update: h.update },
  },
}));

const { PATCH } = await import('@/app/api/employer/settings/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const EMPLOYER_ID = '550e8400-e29b-41d4-a716-446655440010';
const UPDATED = {
  id: EMPLOYER_ID,
  companyName: 'Acme Clinic',
  logoUrl: 'logos/acme.png',
  companyDescription: null,
  companyWebsite: 'https://acme.example',
  companySize: '11-50',
  industry: 'Healthcare',
  contactName: 'Riley Hiring',
  contactEmail: 'riley@acme.example',
  contactPhone: '512-555-0100',
};

const VALID = {
  companyName: 'Acme Clinic',
  contactName: 'Riley Hiring',
  contactEmail: 'riley@acme.example',
};

function patchRequest(body?: unknown) {
  return new Request('http://localhost/api/employer/settings', {
    method: 'PATCH',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('PATCH /api/employer/settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'employer@example.test' });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.update.mockResolvedValue(UPDATED);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before looking up an employer when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await PATCH(patchRequest(VALID) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not an employer', async () => {
    h.getEmployerForUser.mockResolvedValue(null);
    const res = await PATCH(patchRequest(VALID) as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getEmployerForUser).toHaveBeenCalledWith(USER_ID);
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without writing', async () => {
    const res = await PATCH(patchRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 when contactEmail is missing', async () => {
    const res = await PATCH(patchRequest({ companyName: 'Acme Clinic', contactName: 'Riley' }) as never);
    expect(res.status).toBe(400);
    expect(h.update).not.toHaveBeenCalled();
  });

  it.each(['javascript:alert(1)', 'data:text/html,hi', 'vbscript:msgbox(1)', 'not a url'])(
    'rejects companyWebsite %s with 400 and no write',
    async (companyWebsite: string) => {
      const res = await PATCH(patchRequest({ ...VALID, companyWebsite }) as never);
      expect(res.status).toBe(400);
      expect(h.update).not.toHaveBeenCalled();
    },
  );

  it('currently stores a javascript: logoUrl (pinned)', async () => {
    const res = await PATCH(patchRequest({ ...VALID, logoUrl: 'javascript:alert(1)' }) as never);
    expect(res.status).toBe(200);
    expect(h.update).toHaveBeenCalledWith({
      where: { id: EMPLOYER_ID },
      data: expect.objectContaining({ logoUrl: 'javascript:alert(1)' }),
    });
  });

  it('updates the caller employerId row and trims website/phone', async () => {
    const res = await PATCH(
      patchRequest({
        ...VALID,
        companyWebsite: ' https://acme.example/careers ',
        contactPhone: ' 512-555-0100 ',
        industry: 'Healthcare',
        companySize: '11-50',
      }) as never,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(EMPLOYER_ID);
    expect(body.logoUrl).toBe('https://cdn.example.test/employer-logos/logos/acme.png');
    expect(h.update).toHaveBeenCalledWith({
      where: { id: EMPLOYER_ID },
      data: {
        companyName: 'Acme Clinic',
        companyDescription: null,
        companyWebsite: 'https://acme.example/careers',
        companySize: '11-50',
        industry: 'Healthcare',
        contactName: 'Riley Hiring',
        contactEmail: 'riley@acme.example',
        contactPhone: '512-555-0100',
      },
    });
  });

  it('returns 500 when update throws', async () => {
    h.update.mockRejectedValue(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await PATCH(patchRequest(VALID) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
