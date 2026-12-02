// @vitest-environment node
/**
 * PATCH /api/partner/onboarding-profile writes the caller partner row only.
 * Unsigned is 401 before the partner lookup. A non-partner is 403 before
 * parse. contactPhone must be digits/spaces/()-.+ with an optional
 * extension; script or data schemes are 400 without a write.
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

const { PATCH } = await import('@/app/api/partner/onboarding-profile/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const PARTNER_ID = '550e8400-e29b-41d4-a716-446655440020';

function patchRequest(body?: unknown) {
  return new Request('http://localhost/api/partner/onboarding-profile', {
    method: 'PATCH',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('PATCH /api/partner/onboarding-profile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'partner@example.test' });
    h.getPartnerForUser.mockResolvedValue({ partnerId: PARTNER_ID });
    h.update.mockResolvedValue({ id: PARTNER_ID });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before looking up a partner when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await PATCH(patchRequest({ name: 'North ISD' }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getPartnerForUser).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not a partner', async () => {
    h.getPartnerForUser.mockResolvedValue(null);
    const res = await PATCH(patchRequest({ name: 'North ISD' }) as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getPartnerForUser).toHaveBeenCalledWith(USER_ID);
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without writing', async () => {
    const res = await PATCH(patchRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 when name is missing', async () => {
    const res = await PATCH(patchRequest({ contactPhone: '5125550100' }) as never);
    expect(res.status).toBe(400);
    expect(h.update).not.toHaveBeenCalled();
  });

  it.each(['javascript:alert(1)', 'data:text/html,hi', '<img src=x>', 'call me maybe'])(
    'rejects a non-phone contactPhone %s with 400 and no write',
    async (contactPhone: string) => {
      const res = await PATCH(patchRequest({ name: 'North ISD', contactPhone }) as never);
      expect(res.status).toBe(400);
      expect(h.update).not.toHaveBeenCalled();
    },
  );

  it.each(['(512) 555-0100', '+1 512.555.0100', '512-555-0100 ext. 12', ''])(
    'accepts a real phone format %s',
    async (contactPhone: string) => {
      const res = await PATCH(patchRequest({ name: 'North ISD', contactPhone }) as never);
      expect(res.status).toBe(200);
      expect(h.update).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['555-1234 X 12', '555 ext. 9'])('accepts an extension format %s', async (contactPhone: string) => {
    const res = await PATCH(patchRequest({ name: 'North ISD', contactPhone }) as never);
    expect(res.status).toBe(200);
  });

  it.each(['555 1234 ext', '5551234x', 'tel:5551234'])('rejects malformed phone %s', async (contactPhone: string) => {
    const res = await PATCH(patchRequest({ name: 'North ISD', contactPhone }) as never);
    expect(res.status).toBe(400);
    expect(h.update).not.toHaveBeenCalled();
  });

  it('rejects a 200 KB whitespace contactPhone fast (no ReDoS) and writes nothing', async () => {
    const n = 100_000;
    const contactPhone = `${' '.repeat(n)}x${' '.repeat(n)}!`;
    const started = performance.now();
    const res = await PATCH(patchRequest({ name: 'North ISD', contactPhone }) as never);
    const elapsedMs = performance.now() - started;
    expect(res.status).toBe(400);
    expect(h.update).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(500);
  });

  it('updates the caller partnerId row with a trimmed phone', async () => {
    const res = await PATCH(
      patchRequest({
        name: '  North ISD  ',
        organizationType: 'School district',
        contactName: 'Pat Partner',
        contactPhone: ' 512-555-0100 ',
      }) as never,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: PARTNER_ID },
      data: {
        name: 'North ISD',
        organizationType: 'School district',
        contactName: 'Pat Partner',
        contactPhone: '512-555-0100',
      },
    });
  });

  it('returns 500 when update throws', async () => {
    h.update.mockRejectedValue(new Error('db down'));
    const res = await PATCH(patchRequest({ name: 'North ISD' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
