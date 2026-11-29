// @vitest-environment node
/**
 * GET /api/recommend is member-scoped. Unsigned is 401. Lookup is
 * user.findUnique by caller id. Stored career JSON is the source when
 * it has recommendedPrograms; otherwise the catalog default.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  userFindUnique: vi.fn(),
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
      return typeof arg === 'function' ? arg(prisma) : Promise.all(arg as never[]);
    }),
    user: { findUnique: h.userFindUnique },
  },
}));

const { GET } = await import('@/app/api/recommend/route');
const { DEFAULT_RECOMMENDED_PROGRAM_SLUGS } = await import('@/lib/member/recommendPrograms');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';

function getRequest() {
  return new Request('http://localhost/api/recommend');
}

describe('GET /api/recommend', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.userFindUnique.mockResolvedValue({ careerRecommendationJson: null });
  });

  it('returns 401 without reading career JSON when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.userFindUnique).not.toHaveBeenCalled();
  });

  it('looks up the caller userId and falls back to default catalog slugs', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(h.userFindUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: { careerRecommendationJson: true },
    });
    const body = await res.json();
    expect(body.source).toBe('default');
    expect(body.programSlugs).toEqual(DEFAULT_RECOMMENDED_PROGRAM_SLUGS.slice(0, 3));
    expect(body.recommendedPrograms).toHaveLength(3);
  });

  it('uses stored career JSON when recommendedPrograms are present', async () => {
    const storedSlug = DEFAULT_RECOMMENDED_PROGRAM_SLUGS[0];
    h.userFindUnique.mockResolvedValue({
      careerRecommendationJson: {
        recommendedPrograms: [
          {
            programSlug: storedSlug,
            whyRecommended: 'Matches help-desk target',
            recommendationType: 'primary',
          },
        ],
      },
    });
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe('stored');
    expect(body.programSlugs).toEqual([storedSlug]);
    expect(body.recommendedPrograms[0]).toEqual(
      expect.objectContaining({
        programSlug: storedSlug,
        whyRecommended: 'Matches help-desk target',
        recommendationType: 'primary',
      }),
    );
  });
});
