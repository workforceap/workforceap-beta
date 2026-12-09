// @vitest-environment node
/**
 * GET /api/public/interest-profiler/questions spends O*NET credits without
 * a session. Over-quota is 429 before the configured check. Missing IP
 * currently keys the limiter as "unknown" (pinned). Unconfigured O*NET is
 * 503 before the question fetch.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  checkPublicInterestProfilerRateLimit: vi.fn(),
  isOnetConfigured: vi.fn(),
  fetchAllMiniIpQuestions: vi.fn(),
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

vi.mock('@/lib/rate-limit', () => ({
  checkPublicInterestProfilerRateLimit: h.checkPublicInterestProfilerRateLimit,
}));

vi.mock('@/lib/onet/client', () => ({
  isOnetConfigured: h.isOnetConfigured,
}));

vi.mock('@/lib/onet/interestProfiler', () => ({
  fetchAllMiniIpQuestions: h.fetchAllMiniIpQuestions,
}));

const { GET } = await import('@/app/api/public/interest-profiler/questions/route');

const QUESTIONS = [
  { index: 1, text: 'Build kitchen cabinets' },
  { index: 2, text: 'Study the structure of the human body' },
];

function getRequest(headers?: Record<string, string>) {
  return new Request('http://localhost/api/public/interest-profiler/questions', {
    headers,
  });
}

describe('GET /api/public/interest-profiler/questions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.checkPublicInterestProfilerRateLimit.mockResolvedValue({ success: true });
    h.isOnetConfigured.mockReturnValue(true);
    h.fetchAllMiniIpQuestions.mockResolvedValue(QUESTIONS);
  });

  it('returns 429 before O*NET and currently keys missing IP as unknown', async () => {
    h.checkPublicInterestProfilerRateLimit.mockResolvedValue({ success: false });
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: 'Too many requests. Please try again in a little while.',
    });
    expect(h.checkPublicInterestProfilerRateLimit).toHaveBeenCalledWith('unknown');
    expect(h.isOnetConfigured).not.toHaveBeenCalled();
    expect(h.fetchAllMiniIpQuestions).not.toHaveBeenCalled();
  });

  it('uses x-real-ip for the limiter key', async () => {
    h.checkPublicInterestProfilerRateLimit.mockResolvedValue({ success: false });
    await GET(getRequest({ 'x-real-ip': '203.0.113.40' }) as never);
    expect(h.checkPublicInterestProfilerRateLimit).toHaveBeenCalledWith('203.0.113.40');
  });

  it('returns 503 before the question fetch when O*NET is unconfigured', async () => {
    h.isOnetConfigured.mockReturnValue(false);
    const res = await GET(getRequest({ 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'Career matching tools are not configured. Ask your administrator to set ONET_API_KEY.',
    });
    expect(h.fetchAllMiniIpQuestions).not.toHaveBeenCalled();
  });

  it('returns the O*NET question list', async () => {
    const res = await GET(getRequest({ 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ questions: QUESTIONS });
  });

  it('returns 502 when O*NET returns no questions', async () => {
    h.fetchAllMiniIpQuestions.mockResolvedValue([]);
    const res = await GET(getRequest({ 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'No questions returned from O*NET.' });
  });

  it('returns 502 with the stable O*NET message when the fetch throws', async () => {
    h.fetchAllMiniIpQuestions.mockRejectedValue(new Error('upstream 500 body'));
    const res = await GET(getRequest({ 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: 'Career matching is temporarily unavailable. Please try again in a few minutes.',
    });
  });

  it('returns 500 when the limiter throws', async () => {
    h.checkPublicInterestProfilerRateLimit.mockRejectedValue(new Error('redis down'));
    const res = await GET(getRequest({ 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.fetchAllMiniIpQuestions).not.toHaveBeenCalled();
  });
});
