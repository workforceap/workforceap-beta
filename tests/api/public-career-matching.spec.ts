// @vitest-environment node
/**
 * POST /api/public/career-quiz/score and /api/public/interest-profiler/score
 * spend O*NET credits without a session. Over-quota is 429 before parse.
 * Missing IP currently keys the limiter as "unknown" (pinned). Unconfigured
 * O*NET is 503 before parse. Quiz careers are sliced to 6.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  checkPublicInterestProfilerRateLimit: vi.fn(),
  isOnetConfigured: vi.fn(),
  getInterestProfilerResults: vi.fn(),
  getInterestProfilerCareers: vi.fn(),
  applyRiasecCareerFallback: vi.fn(),
  mapIpCareerRowsToProgramSlugs: vi.fn(),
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
  getInterestProfilerResults: h.getInterestProfilerResults,
  getInterestProfilerCareers: h.getInterestProfilerCareers,
}));

vi.mock('@/lib/onet/interestProfilerCareerFallback', () => ({
  applyRiasecCareerFallback: h.applyRiasecCareerFallback,
}));

vi.mock('@/lib/onet/ipMapToPrograms', () => ({
  mapIpCareerRowsToProgramSlugs: h.mapIpCareerRowsToProgramSlugs,
}));

const { POST: quizScore } = await import('@/app/api/public/career-quiz/score/route');
const { POST: profilerScore } = await import('@/app/api/public/interest-profiler/score/route');

const CAREER = { code: '15-1232.00', title: 'Computer User Support Specialists', fit: 'Best' };
const RESULT = [{ code: 'realistic', score: 5 }];

function quizRequest(body?: unknown, headers?: Record<string, string>) {
  return new Request('http://localhost/api/public/career-quiz/score', {
    method: 'POST',
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

function profilerRequest(body?: unknown, headers?: Record<string, string>) {
  return new Request('http://localhost/api/public/interest-profiler/score', {
    method: 'POST',
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('POST /api/public/career-quiz/score', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.checkPublicInterestProfilerRateLimit.mockResolvedValue({ success: true });
    h.isOnetConfigured.mockReturnValue(true);
    h.getInterestProfilerResults.mockResolvedValue({ result: RESULT });
    h.getInterestProfilerCareers.mockResolvedValue({
      career: [CAREER, { ...CAREER, code: '15-1211.00' }, { ...CAREER, code: '15-1212.00' }, { ...CAREER, code: '15-1244.00' }, { ...CAREER, code: '15-1252.00' }, { ...CAREER, code: '15-1299.00' }, { ...CAREER, code: '15-1299.08' }],
      total: 12,
    });
    h.applyRiasecCareerFallback.mockImplementation((careers: unknown[]) => careers);
    h.mapIpCareerRowsToProgramSlugs.mockResolvedValue(['it-support']);
  });

  it('returns 429 before parse when over quota and currently keys missing IP as unknown', async () => {
    h.checkPublicInterestProfilerRateLimit.mockResolvedValue({ success: false });
    const res = await quizScore(quizRequest({ answers: '333333' }) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Too many requests. Please try again in a little while.' });
    expect(h.checkPublicInterestProfilerRateLimit).toHaveBeenCalledWith('unknown');
    expect(h.isOnetConfigured).not.toHaveBeenCalled();
    expect(h.getInterestProfilerResults).not.toHaveBeenCalled();
  });

  it('uses x-real-ip for the limiter key', async () => {
    h.checkPublicInterestProfilerRateLimit.mockResolvedValue({ success: false });
    await quizScore(quizRequest({ answers: '333333' }, { 'x-real-ip': '203.0.113.40' }) as never);
    expect(h.checkPublicInterestProfilerRateLimit).toHaveBeenCalledWith('203.0.113.40');
  });

  it('returns 503 before parse when O*NET is unconfigured', async () => {
    h.isOnetConfigured.mockReturnValue(false);
    const res = await quizScore(quizRequest({ answers: '333333' }, { 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(503);
    expect(h.getInterestProfilerResults).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without scoring', async () => {
    const res = await quizScore(quizRequest('{', { 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(h.getInterestProfilerResults).not.toHaveBeenCalled();
  });

  it('returns 400 when the answers string is the wrong length', async () => {
    const res = await quizScore(quizRequest({ answers: '33' }, { 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(400);
    expect(h.getInterestProfilerResults).not.toHaveBeenCalled();
  });

  it('forwards the 30-item expansion, slices careers to 6, and asks O*NET for 20', async () => {
    const res = await quizScore(quizRequest({ answers: '543211' }, { 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.careers).toHaveLength(6);
    expect(body.careersTotal).toBe(12);
    expect(body.programSlugs).toEqual(['it-support']);
    const answers = h.getInterestProfilerResults.mock.calls[0][0] as string;
    expect(answers).toHaveLength(30);
    expect(h.getInterestProfilerCareers).toHaveBeenCalledWith(answers, { start: 1, end: 20 });
  });

  it('returns 502 with the stable O*NET message when scoring throws', async () => {
    h.getInterestProfilerResults.mockRejectedValue(new Error('upstream 500 body'));
    const res = await quizScore(quizRequest({ answers: '333333' }, { 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: 'Career matching is temporarily unavailable. Please try again in a few minutes.',
    });
  });
});

describe('POST /api/public/interest-profiler/score', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.checkPublicInterestProfilerRateLimit.mockResolvedValue({ success: true });
    h.isOnetConfigured.mockReturnValue(true);
    h.getInterestProfilerResults.mockResolvedValue({ result: RESULT });
    h.getInterestProfilerCareers.mockResolvedValue({ career: [CAREER], total: 1 });
    h.applyRiasecCareerFallback.mockImplementation((careers: unknown[]) => careers);
    h.mapIpCareerRowsToProgramSlugs.mockResolvedValue(['it-support']);
  });

  it('returns 429 before parse when over quota and currently keys missing IP as unknown', async () => {
    h.checkPublicInterestProfilerRateLimit.mockResolvedValue({ success: false });
    const res = await profilerScore(profilerRequest({ answers: '3'.repeat(30) }) as never);
    expect(res.status).toBe(429);
    expect(h.checkPublicInterestProfilerRateLimit).toHaveBeenCalledWith('unknown');
    expect(h.getInterestProfilerResults).not.toHaveBeenCalled();
  });

  it('returns 503 before parse when O*NET is unconfigured', async () => {
    h.isOnetConfigured.mockReturnValue(false);
    const res = await profilerScore(profilerRequest({ answers: '3'.repeat(30) }, { 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(503);
    expect(h.getInterestProfilerResults).not.toHaveBeenCalled();
  });

  it('forwards the 30-item answers and asks O*NET for 40 careers', async () => {
    const answers = '3'.repeat(30);
    const res = await profilerScore(profilerRequest({ answers }, { 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(200);
    expect(h.getInterestProfilerResults).toHaveBeenCalledWith(answers);
    expect(h.getInterestProfilerCareers).toHaveBeenCalledWith(answers, { start: 1, end: 40 });
  });

  it('returns 502 with the stable O*NET message when scoring throws', async () => {
    h.getInterestProfilerResults.mockRejectedValue(new Error('upstream 500 body'));
    const res = await profilerScore(profilerRequest({ answers: '3'.repeat(30) }, { 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: 'Career matching is temporarily unavailable. Please try again in a few minutes.',
    });
  });
});
