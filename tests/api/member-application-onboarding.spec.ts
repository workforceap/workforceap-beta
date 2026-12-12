// @vitest-environment node
/**
 * PATCH /api/member/application-onboarding writes programInterest onto the
 * caller's latest Application (or a new PENDING row) and copies it onto User.
 * Lookup and writes are caller userId only. Unsigned is 401.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findFirst: vi.fn(),
  updateApplication: vi.fn(),
  createApplication: vi.fn(),
  updateUser: vi.fn(),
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
    application: {
      findFirst: h.findFirst,
      update: h.updateApplication,
      create: h.createApplication,
    },
    user: { update: h.updateUser },
  },
}));

const { PATCH } = await import('@/app/api/member/application-onboarding/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const OTHER_ID = '550e8400-e29b-41d4-a716-446655440099';
const APP_ID = '550e8400-e29b-41d4-a716-446655440020';

function patchRequest(body?: unknown) {
  return new Request('http://localhost/api/member/application-onboarding', {
    method: 'PATCH',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('PATCH /api/member/application-onboarding', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.findFirst.mockResolvedValue({ id: APP_ID });
    h.updateApplication.mockResolvedValue({ id: APP_ID });
    h.createApplication.mockResolvedValue({ id: 'new-app' });
    h.updateUser.mockResolvedValue({ id: USER_ID });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await PATCH(patchRequest({ programInterest: 'IT Support' }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without write', async () => {
    const res = await PATCH(patchRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 400 for a blank programInterest', async () => {
    const res = await PATCH(patchRequest({ programInterest: '' }) as never);
    expect(res.status).toBe(400);
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 400 when programInterest exceeds 500 characters', async () => {
    const res = await PATCH(patchRequest({ programInterest: 'x'.repeat(501) }) as never);
    expect(res.status).toBe(400);
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('updates the latest application for the caller userId and copies interest onto User', async () => {
    const res = await PATCH(
      patchRequest({ programInterest: 'IT Support', userId: OTHER_ID, id: OTHER_ID }) as never,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    expect(h.updateApplication).toHaveBeenCalledWith({
      where: { id: APP_ID },
      data: { programInterest: 'IT Support' },
    });
    expect(h.createApplication).not.toHaveBeenCalled();
    expect(h.updateUser).toHaveBeenCalledWith({
      where: { id: USER_ID },
      data: { programInterest: 'IT Support' },
    });
  });

  it('creates a PENDING application for the caller when none exists', async () => {
    h.findFirst.mockResolvedValue(null);
    const before = Date.now();
    const res = await PATCH(patchRequest({ programInterest: 'Cybersecurity' }) as never);
    expect(res.status).toBe(200);
    expect(h.createApplication).toHaveBeenCalledWith({
      data: {
        userId: USER_ID,
        programInterest: 'Cybersecurity',
        status: 'PENDING',
        submittedAt: expect.any(Date),
      },
    });
    const submittedAt = h.createApplication.mock.calls[0][0].data.submittedAt as Date;
    expect(submittedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(h.updateApplication).not.toHaveBeenCalled();
    expect(h.updateUser).toHaveBeenCalledWith({
      where: { id: USER_ID },
      data: { programInterest: 'Cybersecurity' },
    });
  });

  it('returns 500 when the user copy throws', async () => {
    h.updateUser.mockRejectedValue(new Error('db down'));
    const res = await PATCH(patchRequest({ programInterest: 'IT Support' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
