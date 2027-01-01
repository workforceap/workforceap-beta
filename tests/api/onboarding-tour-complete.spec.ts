// @vitest-environment node
/**
 * POST /api/onboarding/tour-complete stamps tourCompletedAt on the caller's
 * own member/employer/partner row. Unsigned is 401. Employer/partner without
 * a matching context is 403 before write. A body id is ignored.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getEmployerForUser: vi.fn(),
  getPartnerForUser: vi.fn(),
  userUpdate: vi.fn(),
  employerUpdate: vi.fn(),
  partnerUpdate: vi.fn(),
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
  getPartnerForUser: h.getPartnerForUser,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    user: { update: h.userUpdate },
    employer: { update: h.employerUpdate },
    partner: { update: h.partnerUpdate },
  },
}));

const { POST } = await import('@/app/api/onboarding/tour-complete/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const OTHER_ID = '550e8400-e29b-41d4-a716-446655440099';
const EMPLOYER_ID = '550e8400-e29b-41d4-a716-446655440010';
const PARTNER_ID = '550e8400-e29b-41d4-a716-446655440011';

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/onboarding/tour-complete', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/onboarding/tour-complete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.getPartnerForUser.mockResolvedValue({ partnerId: PARTNER_ID });
    h.userUpdate.mockResolvedValue({ id: USER_ID });
    h.employerUpdate.mockResolvedValue({ id: EMPLOYER_ID });
    h.partnerUpdate.mockResolvedValue({ id: PARTNER_ID });
  });

  it('returns 401 before write when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ portal: 'member' }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.userUpdate).not.toHaveBeenCalled();
    expect(h.employerUpdate).not.toHaveBeenCalled();
    expect(h.partnerUpdate).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without write', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.userUpdate).not.toHaveBeenCalled();
  });

  it('returns 400 for an unknown portal including counselor', async () => {
    const res = await POST(postRequest({ portal: 'counselor' }) as never);
    expect(res.status).toBe(400);
    expect(h.userUpdate).not.toHaveBeenCalled();
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
  });

  it('stamps the caller userId and ignores a body userId', async () => {
    const before = Date.now();
    const res = await POST(postRequest({ portal: 'member', userId: OTHER_ID, id: OTHER_ID }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.userUpdate).toHaveBeenCalledWith({
      where: { id: USER_ID },
      data: { tourCompletedAt: expect.any(Date) },
    });
    const stamped = h.userUpdate.mock.calls[0][0].data.tourCompletedAt as Date;
    expect(stamped.getTime()).toBeGreaterThanOrEqual(before);
    expect(h.employerUpdate).not.toHaveBeenCalled();
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
  });

  it('returns 403 without write when the caller has no employer context', async () => {
    h.getEmployerForUser.mockResolvedValue(null);
    const res = await POST(postRequest({ portal: 'employer', employerId: OTHER_ID }) as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.employerUpdate).not.toHaveBeenCalled();
  });

  it('writes the caller employerId, not a body employerId', async () => {
    const res = await POST(postRequest({ portal: 'employer', employerId: OTHER_ID }) as never);
    expect(res.status).toBe(200);
    expect(h.employerUpdate).toHaveBeenCalledWith({
      where: { id: EMPLOYER_ID },
      data: { tourCompletedAt: expect.any(Date) },
    });
    expect(h.userUpdate).not.toHaveBeenCalled();
  });

  it('returns 403 without write when the caller has no partner context', async () => {
    h.getPartnerForUser.mockResolvedValue(null);
    const res = await POST(postRequest({ portal: 'partner', partnerId: OTHER_ID }) as never);
    expect(res.status).toBe(403);
    expect(h.partnerUpdate).not.toHaveBeenCalled();
  });

  it('writes the caller partnerId', async () => {
    const res = await POST(postRequest({ portal: 'partner' }) as never);
    expect(res.status).toBe(200);
    expect(h.partnerUpdate).toHaveBeenCalledWith({
      where: { id: PARTNER_ID },
      data: { tourCompletedAt: expect.any(Date) },
    });
  });

  it('returns 500 when the member write throws', async () => {
    h.userUpdate.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({ portal: 'member' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
