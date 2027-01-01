// @vitest-environment node
/**
 * GET /api/recommend is the caller's stored career match JSON, or the
 * catalog default. Unsigned is 401. Lookup is userId only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findUnique: vi.fn(),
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

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    user: { findUnique: h.findUnique },
  },
}));

const { GET } = await import('@/app/api/recommend/route');
const { DEFAULT_RECOMMENDED_PROGRAM_SLUGS } = await import('@/lib/member/recommendPrograms');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const STORED = {
  recommendedPrograms: [
    {
      programSlug: 'it-support-professional-certificate-ibm',
      priority: 1,
      recommendationType: 'primary',
      whyRecommended: 'Fit',
    },
  ],
  topOccupations: [],
  experienceBand: 'beginner',
  supportFlags: { needsComputerSupport: false },
};

function getRequest() {
  return new Request('http://localhost/api/recommend');
}

describe('GET /api/recommend', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.findUnique.mockResolvedValue({ careerRecommendationJson: null });
  });

  it('returns 401 before lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('looks up the caller userId only and uses catalog defaults when empty', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe('default');
    expect(body.programSlugs).toEqual(DEFAULT_RECOMMENDED_PROGRAM_SLUGS.slice(0, 3));
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: { careerRecommendationJson: true },
    });
  });

  it('returns stored program slugs when career JSON is present', async () => {
    h.findUnique.mockResolvedValue({ careerRecommendationJson: STORED });
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe('stored');
    expect(body.programSlugs).toEqual(['it-support-professional-certificate-ibm']);
    expect(body.recommendedPrograms[0]).toMatchObject({
      programSlug: 'it-support-professional-certificate-ibm',
      recommendationType: 'primary',
    });
  });
});
