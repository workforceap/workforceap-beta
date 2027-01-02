// @vitest-environment node
/**
 * POST /api/careers/recommend is a public quiz scorer. Over-quota is 429
 * before parse using the trusted proxy client IP (ignoring spoofed bare
 * x-forwarded-for). Invalid JSON / quiz is 400. A missing or untrusted IP
 * keys the limiter as "unknown".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  checkCareersRecommendRateLimit: vi.fn(),
  buildCareerMatchResult: vi.fn(),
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

const MATCH = { topOccupations: [], recommendedPrograms: [], experienceBand: 'beginner' };

function postRequest(body?: unknown, headers?: Record<string, string>) {
  return new Request('http://localhost/api/careers/recommend', {
    method: 'POST',
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('POST /api/careers/recommend', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.checkCareersRecommendRateLimit.mockResolvedValue({ success: true });
    h.buildCareerMatchResult.mockResolvedValue(MATCH);
  });

  it('returns 429 before parse when over quota, using the trusted proxy client IP instead of spoofed x-forwarded-for', async () => {
    h.checkCareersRecommendRateLimit.mockResolvedValue({ success: false });
    const res = await POST(
      postRequest(QUIZ, {
        'x-vercel-forwarded-for': '203.0.113.40',
        'x-forwarded-for': '198.51.100.9, 10.0.0.1',
      }) as never,
    );
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: 'Too many requests. Please wait a moment and try again.',
    });
    expect(h.checkCareersRecommendRateLimit).toHaveBeenCalledWith('203.0.113.40');
    expect(h.buildCareerMatchResult).not.toHaveBeenCalled();
  });

  it('ignores a bare spoofed x-forwarded-for header and keys the limiter as unknown', async () => {
    const res = await POST(
      postRequest(QUIZ, { 'x-forwarded-for': '198.51.100.9, 203.0.113.40' }) as never,
    );
    expect(res.status).toBe(200);
    expect(h.checkCareersRecommendRateLimit).toHaveBeenCalledWith('unknown');
  });

  it('keys the limiter as unknown when no client IP is present', async () => {
    const res = await POST(postRequest(QUIZ) as never);
    expect(res.status).toBe(200);
    expect(h.checkCareersRecommendRateLimit).toHaveBeenCalledWith('unknown');
  });

  it('returns 400 on invalid JSON without scoring', async () => {
    const res = await POST(postRequest('{', { 'x-real-ip': '203.0.113.10' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(h.buildCareerMatchResult).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid quiz answers without scoring', async () => {
    const res = await POST(postRequest({ q1: 'computers' }, { 'x-real-ip': '203.0.113.10' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid quiz answers' });
    expect(h.buildCareerMatchResult).not.toHaveBeenCalled();
  });

  it('forwards quiz answers and optional ipRiasec to the matcher', async () => {
    const ipRiasec = {
      realistic: 1,
      investigative: 5,
      artistic: 2,
      social: 3,
      enterprising: 4,
      conventional: 2,
    };
    const res = await POST(postRequest({ ...QUIZ, ipRiasec }, { 'x-real-ip': '203.0.113.10' }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(MATCH);
    expect(h.buildCareerMatchResult).toHaveBeenCalledWith(QUIZ, { ipRiasec });
  });

  it('returns 500 when scoring throws', async () => {
    h.buildCareerMatchResult.mockRejectedValue(new Error('onet down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await POST(postRequest(QUIZ, { 'x-real-ip': '203.0.113.10' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
