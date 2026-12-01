// @vitest-environment node
/**
 * POST /api/careers/recommend is a public quiz scorer. Rate-limit runs before
 * parse (429). Invalid JSON / quiz answers are 400 without scoring. The first
 * x-forwarded-for hop is the limiter key.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  checkCareersRecommendRateLimit: vi.fn(),
  buildCareerMatchResult: vi.fn(),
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

vi.mock('@/lib/rate-limit', () => ({
  checkCareersRecommendRateLimit: h.checkCareersRecommendRateLimit,
}));

vi.mock('@/lib/onet/recommend', () => ({
  buildCareerMatchResult: h.buildCareerMatchResult,
}));

const { POST } = await import('@/app/api/careers/recommend/route');

const QUIZ = {
  q1: 'computers',
  q2: 'brand_new',
  q3: 'as_fast',
  q4: 'salary',
  q5: 'comfortable',
  q6: 'yes_computer',
} as const;

const MATCH = { programs: [{ slug: 'it-support', score: 0.9 }] };

function postRequest(body?: unknown, headers?: Record<string, string>) {
  return new Request('http://localhost/api/careers/recommend', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('POST /api/careers/recommend', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.checkCareersRecommendRateLimit.mockResolvedValue({ success: true });
    h.buildCareerMatchResult.mockResolvedValue(MATCH);
  });

  it('returns 429 before parse when the IP is over quota', async () => {
    h.checkCareersRecommendRateLimit.mockResolvedValue({ success: false });
    const res = await POST(
      postRequest(QUIZ, { 'x-forwarded-for': '203.0.113.10, 10.0.0.1' }) as never,
    );
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Too many requests. Please wait a moment and try again.' });
    expect(h.checkCareersRecommendRateLimit).toHaveBeenCalledWith('203.0.113.10');
    expect(h.buildCareerMatchResult).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without scoring', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(h.buildCareerMatchResult).not.toHaveBeenCalled();
  });

  it('returns 400 for invalid quiz answers without scoring', async () => {
    const res = await POST(postRequest({ q1: 'not-a-choice' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid quiz answers' });
    expect(h.buildCareerMatchResult).not.toHaveBeenCalled();
  });

  it('scores the quiz and forwards optional ipRiasec', async () => {
    const ipRiasec = {
      realistic: 1,
      investigative: 2,
      artistic: 3,
      social: 4,
      enterprising: 5,
      conventional: 6,
    };
    const res = await POST(
      postRequest({ ...QUIZ, ipRiasec }, { 'x-real-ip': '198.51.100.20' }) as never,
    );
    expect(res.status).toBe(200);
    expect(h.checkCareersRecommendRateLimit).toHaveBeenCalledWith('198.51.100.20');
    expect(h.buildCareerMatchResult).toHaveBeenCalledWith(QUIZ, { ipRiasec });
    expect(await res.json()).toEqual(MATCH);
  });

  it('uses unknown as the limiter key when no client IP header is present', async () => {
    const res = await POST(postRequest(QUIZ) as never);
    expect(res.status).toBe(200);
    expect(h.checkCareersRecommendRateLimit).toHaveBeenCalledWith('unknown');
  });

  it('returns 500 when scoring throws', async () => {
    h.buildCareerMatchResult.mockRejectedValue(new Error('onet down'));
    const res = await POST(postRequest(QUIZ) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
