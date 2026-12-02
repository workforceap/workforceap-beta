// @vitest-environment node
/**
 * PATCH /api/employer/onboarding-profile writes the caller employer row only.
 * Unsigned is 401 before the employer lookup. A non-employer is 403 before
 * parse. companyWebsite must be an http(s) URL; javascript:/data: schemes
 * are 400 without a write.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getEmployerForUser: vi.fn(),
  update: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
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

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    employer: { update: h.update },
  },
}));

const { PATCH } = await import('@/app/api/employer/onboarding-profile/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const EMPLOYER_ID = '550e8400-e29b-41d4-a716-446655440010';

function patchRequest(body?: unknown) {
  return new Request('http://localhost/api/employer/onboarding-profile', {
    method: 'PATCH',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('PATCH /api/employer/onboarding-profile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'employer@example.test' });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.update.mockResolvedValue({ id: EMPLOYER_ID });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before looking up an employer when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await PATCH(patchRequest({ companyName: 'Acme Clinic' }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not an employer', async () => {
    h.getEmployerForUser.mockResolvedValue(null);
    const res = await PATCH(patchRequest({ companyName: 'Acme Clinic' }) as never);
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

  it('returns 400 when companyName is missing', async () => {
    const res = await PATCH(patchRequest({ industry: 'Healthcare' }) as never);
    expect(res.status).toBe(400);
    expect(h.update).not.toHaveBeenCalled();
  });

  it('updates the caller employerId row, stores a blank website as null, and keeps an https website', async () => {
    const blank = await PATCH(
      patchRequest({
        companyName: '  Acme Clinic  ',
        industry: 'Healthcare IT',
        companySize: '11-50',
        companyWebsite: '',
      }) as never,
    );
    expect(blank.status).toBe(200);
    expect(await blank.json()).toEqual({ ok: true });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: EMPLOYER_ID },
      data: {
        companyName: 'Acme Clinic',
        industry: 'Healthcare IT',
        companySize: '11-50',
        companyWebsite: null,
      },
    });

    h.update.mockClear();
    const safe = await PATCH(
      patchRequest({ companyName: 'Acme Clinic', companyWebsite: ' https://acme.example/careers ' }) as never,
    );
    expect(safe.status).toBe(200);
    expect(h.update).toHaveBeenCalledWith({
      where: { id: EMPLOYER_ID },
      data: {
        companyName: 'Acme Clinic',
        industry: null,
        companySize: null,
        companyWebsite: 'https://acme.example/careers',
      },
    });
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'https://user:pass@acme.example',
    'not a url',
  ])('rejects companyWebsite %s with 400 and no write', async (companyWebsite: string) => {
    const res = await PATCH(patchRequest({ companyName: 'Acme Clinic', companyWebsite }) as never);
    expect(res.status).toBe(400);
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 500 when update throws', async () => {
    h.update.mockRejectedValue(new Error('db down'));
    const res = await PATCH(patchRequest({ companyName: 'Acme Clinic' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
