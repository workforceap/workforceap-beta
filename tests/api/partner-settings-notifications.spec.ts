// @vitest-environment node
/**
 * PATCH /api/partner/settings/notifications writes the caller partner row
 * only. Unsigned is 401 before the partner lookup. A non-partner is 403
 * before parse. Empty / invalid bodies 400 without a write.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getPartnerForUser: vi.fn(),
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
  getPartnerForUser: h.getPartnerForUser,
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
    partner: { update: h.update },
  },
}));

const { PATCH } = await import('@/app/api/partner/settings/notifications/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const PARTNER_ID = '550e8400-e29b-41d4-a716-446655440020';
const PREFS = {
  notifyOnEnrollment: true,
  notifyOnCourse: false,
  notifyOnCertified: true,
  notifyOnPlaced: false,
};

function patchRequest(body?: unknown) {
  return new Request('http://localhost/api/partner/settings/notifications', {
    method: 'PATCH',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('PATCH /api/partner/settings/notifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'partner@example.test' });
    h.getPartnerForUser.mockResolvedValue({ partnerId: PARTNER_ID });
    h.update.mockResolvedValue(PREFS);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before looking up a partner when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await PATCH(patchRequest({ notifyOnEnrollment: true }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getPartnerForUser).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not a partner', async () => {
    h.getPartnerForUser.mockResolvedValue(null);
    const res = await PATCH(patchRequest({ notifyOnEnrollment: true }) as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Not a partner' });
    expect(h.getPartnerForUser).toHaveBeenCalledWith(USER_ID);
    expect(h.update).not.toHaveBeenCalled();
  });

  it('currently 400s invalid JSON as no fields to update (pinned)', async () => {
    const res = await PATCH(patchRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'No fields to update' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 Invalid data when a flag is not a boolean', async () => {
    const res = await PATCH(patchRequest({ notifyOnEnrollment: 'yes' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'Invalid data' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('ignores partnerId in the body and updates the caller partnerId row', async () => {
    const res = await PATCH(
      patchRequest({
        notifyOnEnrollment: true,
        notifyOnCourse: false,
        partnerId: '550e8400-e29b-41d4-a716-446655440099',
      }) as never,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, preferences: PREFS });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: PARTNER_ID },
      data: { notifyOnEnrollment: true, notifyOnCourse: false },
      select: {
        notifyOnEnrollment: true,
        notifyOnCourse: true,
        notifyOnCertified: true,
        notifyOnPlaced: true,
      },
    });
  });

  it('returns 500 when update throws', async () => {
    h.update.mockRejectedValue(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await PATCH(patchRequest({ notifyOnPlaced: true }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
