// @vitest-environment node
/**
 * GET /api/member/interest-profiler/questions and POST .../score spend O*NET
 * credits for a signed-in member. Unsigned is 401. Over-quota is 429 before
 * parse. Unconfigured O*NET is 503 before parse. Score saves the caller as
 * skill_assessment; a save throw still 200 (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  checkInterestProfilerRateLimit: vi.fn(),
  isOnetConfigured: vi.fn(),
  fetchAllMiniIpQuestions: vi.fn(),
  getInterestProfilerResults: vi.fn(),
  getInterestProfilerCareers: vi.fn(),
  applyRiasecCareerFallback: vi.fn(),
  mapIpCareerRowsToProgramSlugs: vi.fn(),
  saveAIToolResult: vi.fn(),
  ensureUserInDb: vi.fn(),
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

vi.mock('@/lib/rate-limit', () => ({
  checkInterestProfilerRateLimit: h.checkInterestProfilerRateLimit,
}));

vi.mock('@/lib/onet/client', () => ({
  isOnetConfigured: h.isOnetConfigured,
}));

vi.mock('@/lib/onet/interestProfiler', () => ({
  fetchAllMiniIpQuestions: h.fetchAllMiniIpQuestions,
  getInterestProfilerResults: h.getInterestProfilerResults,
  getInterestProfilerCareers: h.getInterestProfilerCareers,
}));

vi.mock('@/lib/onet/interestProfilerCareerFallback', () => ({
  applyRiasecCareerFallback: h.applyRiasecCareerFallback,
}));

vi.mock('@/lib/onet/ipMapToPrograms', () => ({
  mapIpCareerRowsToProgramSlugs: h.mapIpCareerRowsToProgramSlugs,
}));

vi.mock('@/lib/ai/saveResult', () => ({
  saveAIToolResult: h.saveAIToolResult,
}));

vi.mock('@/lib/auth/ensureUser', () => ({
  ensureUserInDb: h.ensureUserInDb,
}));

const { GET: getQuestions } = await import('@/app/api/member/interest-profiler/questions/route');
const { POST: scoreProfiler } = await import('@/app/api/member/interest-profiler/score/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const USER = { id: USER_ID, email: 'pat@example.test' };
const CAREER = { code: '15-1232.00', title: 'Computer User Support Specialists', fit: 'Best' };
const RESULT = [{ code: 'realistic', score: 5 }];
const QUESTIONS = [{ index: 1, text: 'Build kitchen cabinets' }];
const ANSWERS = '3'.repeat(30);

function scoreRequest(body?: unknown) {
  return new Request('http://localhost/api/member/interest-profiler/score', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : {
          body: typeof body === 'string' ? body : JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        }),
  });
}

describe('GET /api/member/interest-profiler/questions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue(USER);
    h.isOnetConfigured.mockReturnValue(true);
    h.fetchAllMiniIpQuestions.mockResolvedValue(QUESTIONS);
  });

  it('returns 401 before the configured check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await getQuestions();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isOnetConfigured).not.toHaveBeenCalled();
    expect(h.fetchAllMiniIpQuestions).not.toHaveBeenCalled();
  });

  it('returns 503 before the question fetch when O*NET is unconfigured', async () => {
    h.isOnetConfigured.mockReturnValue(false);
    const res = await getQuestions();
    expect(res.status).toBe(503);
    expect(h.fetchAllMiniIpQuestions).not.toHaveBeenCalled();
  });

  it('returns 502 when O*NET returns no questions', async () => {
    h.fetchAllMiniIpQuestions.mockResolvedValue([]);
    const res = await getQuestions();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'No questions returned from O*NET.' });
  });

  it('returns 502 with the stable member copy when the fetch throws', async () => {
    h.fetchAllMiniIpQuestions.mockRejectedValue(new Error('upstream 500 body'));
    const res = await getQuestions();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: 'Unable to load the interest profiler questions right now. Please try again in a few minutes.',
    });
  });

  it('returns 500 when getUser throws', async () => {
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await getQuestions();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('POST /api/member/interest-profiler/score', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue(USER);
    h.checkInterestProfilerRateLimit.mockResolvedValue({ success: true });
    h.isOnetConfigured.mockReturnValue(true);
    h.getInterestProfilerResults.mockResolvedValue({ result: RESULT });
    h.getInterestProfilerCareers.mockResolvedValue({ career: [CAREER], total: 1 });
    h.applyRiasecCareerFallback.mockImplementation((careers: unknown[]) => careers);
    h.mapIpCareerRowsToProgramSlugs.mockResolvedValue(['it-support']);
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.saveAIToolResult.mockResolvedValue('result-1');
  });

  it('returns 401 before rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await scoreProfiler(scoreRequest({ answers: ANSWERS }) as never);
    expect(res.status).toBe(401);
    expect(h.checkInterestProfilerRateLimit).not.toHaveBeenCalled();
    expect(h.getInterestProfilerResults).not.toHaveBeenCalled();
  });

  it('returns 429 before parse when over quota', async () => {
    h.checkInterestProfilerRateLimit.mockResolvedValue({ success: false });
    const res = await scoreProfiler(scoreRequest({ answers: ANSWERS }) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: 'Too many requests. Please try again in a little while.',
    });
    expect(h.checkInterestProfilerRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.isOnetConfigured).not.toHaveBeenCalled();
    expect(h.getInterestProfilerResults).not.toHaveBeenCalled();
  });

  it('returns 503 before parse when O*NET is unconfigured', async () => {
    h.isOnetConfigured.mockReturnValue(false);
    const res = await scoreProfiler(scoreRequest({ answers: ANSWERS }) as never);
    expect(res.status).toBe(503);
    expect(h.getInterestProfilerResults).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without scoring', async () => {
    const res = await scoreProfiler(scoreRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(h.getInterestProfilerResults).not.toHaveBeenCalled();
  });

  it('returns 400 when the answers string is the wrong length', async () => {
    const res = await scoreProfiler(scoreRequest({ answers: '33' }) as never);
    expect(res.status).toBe(400);
    expect(h.getInterestProfilerResults).not.toHaveBeenCalled();
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('forwards the 30-item answers, asks O*NET for 40 careers, and saves the caller', async () => {
    const res = await scoreProfiler(scoreRequest({ answers: ANSWERS }) as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.programSlugs).toEqual(['it-support']);
    expect(body.resultId).toBe('result-1');
    expect(h.getInterestProfilerResults).toHaveBeenCalledWith(ANSWERS);
    expect(h.getInterestProfilerCareers).toHaveBeenCalledWith(ANSWERS, { start: 1, end: 40 });
    expect(h.ensureUserInDb).toHaveBeenCalledWith(USER);
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      USER_ID,
      'skill_assessment',
      'Interest Profiler (30 questions)',
      expect.stringContaining('"source":"interest_profiler"'),
    );
    const saved = JSON.parse(h.saveAIToolResult.mock.calls[0][3] as string);
    expect(saved.answers).toBe(ANSWERS);
  });

  it('still 200 when save throws (pinned)', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('db down'));
    const res = await scoreProfiler(scoreRequest({ answers: ANSWERS }) as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.resultId).toBeNull();
    expect(body.programSlugs).toEqual(['it-support']);
  });

  it('returns 502 with the stable member copy when scoring throws', async () => {
    h.getInterestProfilerResults.mockRejectedValue(new Error('upstream 500 body'));
    const res = await scoreProfiler(scoreRequest({ answers: ANSWERS }) as never);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: 'Unable to score your interest profile right now. Please try again in a few minutes.',
    });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('returns 500 when getUser throws', async () => {
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await scoreProfiler(scoreRequest({ answers: ANSWERS }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
