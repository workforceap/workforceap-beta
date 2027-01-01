// @vitest-environment node
/**
 * GET /api/admin/onet/search spends an O*NET lookup. Unsigned is 401.
 * Non-admin is 403 before the provider call. q shorter than 2 characters
 * returns an empty list without spending O*NET.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  searchOccupations: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextRequest extends Request {
    get nextUrl() {
      return new URL(this.url);
    }
  }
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

vi.mock('@/lib/onet/client', () => ({
  searchOccupations: h.searchOccupations,
}));

const { GET } = await import('@/app/api/admin/onet/search/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const OCCUPATIONS = [{ code: '15-1232.00', title: 'Computer User Support Specialists' }];

function request(query = '?q=welder') {
  const req = new Request(`http://localhost/api/admin/onet/search${query}`);
  Object.defineProperty(req, 'nextUrl', { value: new URL(req.url) });
  return req;
}

describe('GET /api/admin/onet/search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.searchOccupations.mockResolvedValue(OCCUPATIONS);
  });

  it('returns 401 before admin check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(request() as never);
    expect(res.status).toBe(401);
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.searchOccupations).not.toHaveBeenCalled();
  });

  it('returns 403 before O*NET when the caller is not an admin', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await GET(request() as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.requireAdmin).toHaveBeenCalledWith(USER_ID);
    expect(h.searchOccupations).not.toHaveBeenCalled();
  });

  it('returns an empty list without O*NET when q is shorter than 2 characters', async () => {
    const res = await GET(request('?q=w') as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ occupations: [] });
    expect(h.searchOccupations).not.toHaveBeenCalled();
  });

  it('returns occupations for an admin query', async () => {
    const res = await GET(request('?q=support') as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ occupations: OCCUPATIONS });
    expect(h.searchOccupations).toHaveBeenCalledWith('support');
  });

  it('returns 500 when requireAdmin throws an unexpected error', async () => {
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await GET(request() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.searchOccupations).not.toHaveBeenCalled();
  });
});
