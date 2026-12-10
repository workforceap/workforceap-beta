// @vitest-environment node
/**
 * GET /api/admin/onet/mappings lists career-program rows. Unsigned is 401.
 * Non-admin is 403 before the mapping read. The list is capped at 500 and
 * ordered by code / band / priority.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  findMany: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextRequest extends Request {}
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextRequest: MockNextRequest, NextResponse: MockNextResponse };
});

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  requireAdmin: h.requireAdmin,
}));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: typeof prisma) => unknown)(prisma) : Promise.all(arg as unknown[]),
    ),
    careerProgramMapping: { findMany: h.findMany },
  };
  return { prisma };
});

const { GET } = await import('@/app/api/admin/onet/mappings/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const ROW = {
  id: '550e8400-e29b-41d4-a716-446655440010',
  onetCode: '15-1232.00',
  programSlug: 'google-it-support',
  priority: 1,
};

function request(query = '') {
  return new Request(`http://localhost/api/admin/onet/mappings${query}`);
}

describe('GET /api/admin/onet/mappings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.findMany.mockResolvedValue([ROW]);
  });

  it('returns 401 before admin check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(request() as never);
    expect(res.status).toBe(401);
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 403 before the mapping read when the caller is not an admin', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await GET(request() as never);
    expect(res.status).toBe(403);
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('lists mappings ordered by code, band, and priority with take 500', async () => {
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mappings: [ROW] });
    expect(h.findMany).toHaveBeenCalledWith({
      where: {},
      orderBy: [{ onetCode: 'asc' }, { experienceBand: 'asc' }, { priority: 'asc' }],
      take: 500,
    });
  });

  it('forwards onetCode and programSlug filters', async () => {
    const res = await GET(request('?onetCode=15-1232.00&programSlug=google-it-support') as never);
    expect(res.status).toBe(200);
    expect(h.findMany).toHaveBeenCalledWith({
      where: { onetCode: '15-1232.00', programSlug: 'google-it-support' },
      orderBy: [{ onetCode: 'asc' }, { experienceBand: 'asc' }, { priority: 'asc' }],
      take: 500,
    });
  });

  it('returns 500 when the mapping read throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(request() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
