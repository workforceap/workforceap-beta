// @vitest-environment node
/**
 * POST /api/member/interview-request stamps interviewRequestedAt on the
 * caller's own user row. Unsigned is 401. Missing/ineligible/complete rows
 * 400/404 without write. Already-requested is a no-op. A body userId cannot
 * exist because the route takes no body.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findUnique: vi.fn(),
  updateUser: vi.fn(),
  awardPoints: vi.fn(),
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

vi.mock('@/lib/member/points', () => ({
  awardPoints: h.awardPoints,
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
    user: { findUnique: h.findUnique, update: h.updateUser },
  },
}));

const { POST } = await import('@/app/api/member/interview-request/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';

const ELIGIBLE = {
  interviewEligible: true,
  interviewRequestedAt: null,
  interviewCompletedAt: null,
  phone: '5125550100',
  profile: { profileAddress: '123 Main St' },
};

function postRequest() {
  return new Request('http://localhost/api/member/interview-request', { method: 'POST' });
}

describe('POST /api/member/interview-request', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.findUnique.mockResolvedValue(ELIGIBLE);
    h.updateUser.mockResolvedValue({ id: USER_ID });
    h.awardPoints.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('looks up the caller userId and 404s a missing row without write', async () => {
    h.findUnique.mockResolvedValue(null);
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'User not found' });
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: {
        interviewEligible: true,
        interviewRequestedAt: true,
        interviewCompletedAt: true,
        phone: true,
        profile: { select: { profileAddress: true } },
      },
    });
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('returns 400 without write when pre-screening is incomplete', async () => {
    h.findUnique.mockResolvedValue({ ...ELIGIBLE, interviewEligible: false });
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Complete pre-screening before requesting an interview.' });
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('returns 400 without write when the interview is already complete', async () => {
    h.findUnique.mockResolvedValue({ ...ELIGIBLE, interviewCompletedAt: new Date('2026-11-01T00:00:00.000Z') });
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Interview is already marked complete.' });
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('no-ops when the caller already requested', async () => {
    h.findUnique.mockResolvedValue({ ...ELIGIBLE, interviewRequestedAt: new Date('2026-11-01T00:00:00.000Z') });
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, alreadyRequested: true });
    expect(h.updateUser).not.toHaveBeenCalled();
    expect(h.awardPoints).not.toHaveBeenCalled();
  });

  it('returns 400 without write when phone or address is missing', async () => {
    h.findUnique.mockResolvedValue({ ...ELIGIBLE, phone: '512' });
    const shortPhone = await POST(postRequest() as never);
    expect(shortPhone.status).toBe(400);
    expect(await shortPhone.json()).toEqual({
      error: 'Add your phone and physical address in Profile before scheduling.',
    });

    h.findUnique.mockResolvedValue({ ...ELIGIBLE, profile: { profileAddress: 'x' } });
    const shortAddr = await POST(postRequest() as never);
    expect(shortAddr.status).toBe(400);
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('stamps interviewRequestedAt on the caller and awards first-request points', async () => {
    const before = Date.now();
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.updateUser).toHaveBeenCalledWith({
      where: { id: USER_ID },
      data: { interviewRequestedAt: expect.any(Date) },
    });
    const stamped = h.updateUser.mock.calls[0][0].data.interviewRequestedAt as Date;
    expect(stamped.getTime()).toBeGreaterThanOrEqual(before);
    expect(h.awardPoints).toHaveBeenCalledWith(USER_ID, 'interview_requested', 'first-request');
  });

  it('returns 500 when the lookup throws', async () => {
    h.findUnique.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to process interview request' });
    expect(h.updateUser).not.toHaveBeenCalled();
  });
});
