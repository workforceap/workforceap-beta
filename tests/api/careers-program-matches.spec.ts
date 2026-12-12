// @vitest-environment node
/**
 * GET /api/careers/program-matches/[programSlug] is a public catalog read.
 * Over-quota is 429 before the catalog. Unknown slugs 404 without SQL. Active
 * mappings are capped at take 100.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getClientIpFromRequest: vi.fn(),
  checkPublicCareersGetRateLimit: vi.fn(),
  getProgramBySlug: vi.fn(),
  findMany: vi.fn(),
  captureApiError: vi.fn(),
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

vi.mock('@/lib/http/clientIp', () => ({
  getClientIpFromRequest: h.getClientIpFromRequest,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkPublicCareersGetRateLimit: h.checkPublicCareersGetRateLimit,
}));

vi.mock('@/lib/content/programs', () => ({
  getProgramBySlug: h.getProgramBySlug,
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    careerProgramMapping: { findMany: h.findMany },
  },
}));

const { GET } = await import('@/app/api/careers/program-matches/[programSlug]/route');

const SLUG = 'it-support';
const PROGRAM = { title: 'IT Support Professional' };

function getRequest(slug = SLUG) {
  return new Request(`http://localhost/api/careers/program-matches/${slug}`, {
    headers: { 'x-real-ip': '203.0.113.10' },
  });
}

function params(programSlug: string) {
  return { params: Promise.resolve({ programSlug }) };
}

describe('GET /api/careers/program-matches/[programSlug]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getClientIpFromRequest.mockReturnValue('203.0.113.10');
    h.checkPublicCareersGetRateLimit.mockResolvedValue({ success: true });
    h.getProgramBySlug.mockReturnValue(PROGRAM);
    h.findMany.mockResolvedValue([
      {
        experienceBand: 'entry',
        priority: 1,
        recommendationType: 'primary',
        whyRecommended: 'Help-desk path',
        occupation: {
          onetCode: '15-1232.00',
          title: 'Computer User Support Specialists',
          description: 'Help users.',
          jobFamily: 'Computer and Mathematical',
        },
      },
    ]);
  });

  it('returns 429 before catalog when the IP is over quota', async () => {
    h.checkPublicCareersGetRateLimit.mockResolvedValue({ success: false });
    const res = await GET(getRequest() as never, params(SLUG));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Too many requests. Please try again later.' });
    expect(h.checkPublicCareersGetRateLimit).toHaveBeenCalledWith('203.0.113.10');
    expect(h.getProgramBySlug).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('keys the limiter as unknown when the request has no client IP (pinned)', async () => {
    h.getClientIpFromRequest.mockReturnValue('unknown');
    h.checkPublicCareersGetRateLimit.mockResolvedValue({ success: false });
    const res = await GET(getRequest() as never, params(SLUG));
    expect(res.status).toBe(429);
    expect(h.checkPublicCareersGetRateLimit).toHaveBeenCalledWith('unknown');
    expect(h.getProgramBySlug).not.toHaveBeenCalled();
  });

  it('returns 400 for a blank slug without SQL', async () => {
    const res = await GET(getRequest('%20') as never, params('   '));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Missing program slug' });
    expect(h.getProgramBySlug).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown program without SQL', async () => {
    h.getProgramBySlug.mockReturnValue(undefined);
    const res = await GET(getRequest('not-a-program') as never, params('not-a-program'));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Unknown program' });
    expect(h.getProgramBySlug).toHaveBeenCalledWith('not-a-program');
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns mapped occupations with take 100 keyed by the catalog slug', async () => {
    const res = await GET(getRequest() as never, params(SLUG));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      programSlug: SLUG,
      programTitle: 'IT Support Professional',
      occupations: [
        {
          onetCode: '15-1232.00',
          title: 'Computer User Support Specialists',
          description: 'Help users.',
          jobFamily: 'Computer and Mathematical',
          experienceBand: 'entry',
          priority: 1,
          recommendationType: 'primary',
          whyRecommended: 'Help-desk path',
        },
      ],
    });
    expect(h.findMany).toHaveBeenCalledWith({
      where: { programSlug: SLUG, isActive: true },
      include: {
        occupation: {
          select: {
            onetCode: true,
            title: true,
            description: true,
            jobFamily: true,
          },
        },
      },
      orderBy: [{ onetCode: 'asc' }, { experienceBand: 'asc' }, { priority: 'asc' }],
      take: 100,
    });
  });

  it('returns 500 when the mapping read throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never, params(SLUG));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});
