// @vitest-environment node
/**
 * GET /api/member/program-comparison is login-gated static catalog copy.
 * Unsigned is 401 before the catalog read. The payload omits salary bands.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getProgramComparisonTracks: vi.fn(),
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

vi.mock('@/lib/content/programComparisonTracks', () => ({
  getProgramComparisonTracks: h.getProgramComparisonTracks,
}));

const { GET } = await import('@/app/api/member/program-comparison/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';

function getRequest() {
  return new Request('http://localhost/api/member/program-comparison');
}

describe('GET /api/member/program-comparison', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getProgramComparisonTracks.mockReturnValue([
      {
        slug: 'it-support-professional-certificate-google',
        shortName: 'Google IT Support',
        duration: '3-6 months',
        difficulty: 'Beginner',
        demand: 'High',
        certs: 'Google IT Support',
        categoryLabel: 'IT',
        categoryOrder: 1,
      },
    ]);
  });

  it('returns 401 before the catalog read when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getProgramComparisonTracks).not.toHaveBeenCalled();
  });

  it('returns the featured tracks without salary fields', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      tracks: [
        {
          slug: 'it-support-professional-certificate-google',
          shortName: 'Google IT Support',
          duration: '3-6 months',
          difficulty: 'Beginner',
          demand: 'High',
          certs: 'Google IT Support',
        },
      ],
    });
    expect(h.getProgramComparisonTracks).toHaveBeenCalledTimes(1);
  });

  it('returns 500 when getUser throws', async () => {
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.getProgramComparisonTracks).not.toHaveBeenCalled();
  });
});
