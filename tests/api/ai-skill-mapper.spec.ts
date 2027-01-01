// @vitest-environment node
/**
 * GET /api/ai/skill-mapper spends an O*NET (or demo) lookup and may persist
 * a skill_assessment row. Unsigned is 401. 429 is currently counted before
 * the 2-character occupation check (pinned). Save failure still 200 (pinned).
 * Inner provider throw currently echoes the error message (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  denyMemberAi: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  isOnetConfigured: vi.fn(),
  getOccupationSkills: vi.fn(),
  searchOccupations: vi.fn(),
  saveAIToolResult: vi.fn(),
  ensureUserInDb: vi.fn(),
  trackEvent: vi.fn(),
  captureApiError: vi.fn(),
  findMany: vi.fn(),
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

// Who may use the tool is covered in tests/lib/member-ai-self-serve.spec.ts.
vi.mock('@/lib/auth/requireMemberAiAccess', () => ({
  denyUnlessMemberAiSelfServe: h.denyMemberAi,
}));

vi.mock('@/lib/auth/ensureUser', () => ({
  ensureUserInDb: h.ensureUserInDb,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

vi.mock('@/lib/onet/client', () => ({
  isOnetConfigured: h.isOnetConfigured,
}));

vi.mock('@/lib/ai/onetSkills', () => ({
  searchOccupations: h.searchOccupations,
  getOccupationSkills: h.getOccupationSkills,
  mapSkillsToRadarAxes: vi.fn(() => [{ axis: 'Technology', value: 70, maxValue: 100, hasData: true }]),
}));

vi.mock('@/lib/ai/saveResult', () => ({
  saveAIToolResult: h.saveAIToolResult,
}));

vi.mock('@/lib/events/track', () => ({
  trackEvent: h.trackEvent,
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/content/programs', () => ({
  getProgramBySlug: vi.fn(() => null),
}));

vi.mock('@/lib/content/programTitle', () => ({
  programDisplayTitle: (slug: string) => slug,
}));

vi.mock('@/lib/content/courseSkillMap', () => ({
  getFallbackDesignScore: vi.fn(),
}));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: typeof prisma) => unknown)(prisma) : Promise.all(arg as unknown[]),
    ),
    careerProgramMapping: { findMany: h.findMany },
  };
  return { prisma };
});

const { GET } = await import('@/app/api/ai/skill-mapper/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const DEMO_CODE = '15-1252.00';

function request(query: string) {
  return new Request(`http://localhost/api/ai/skill-mapper${query}`);
}

describe('GET /api/ai/skill-mapper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.denyMemberAi.mockResolvedValue(null);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.isOnetConfigured.mockReturnValue(false);
    h.findMany.mockResolvedValue([]);
    h.saveAIToolResult.mockResolvedValue('result-1');
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.trackEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(request(`?code=${DEMO_CODE}`) as never);
    expect(res.status).toBe(401);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('stops at a member-access refusal before quota or spend', async () => {
    h.denyMemberAi.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
    );
    const res = await GET(request(`?code=${DEMO_CODE}`) as never);
    expect(res.status).toBe(403);
    expect(h.denyMemberAi).toHaveBeenCalledWith(USER_ID);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.searchOccupations).not.toHaveBeenCalled();
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('returns 429 before occupation validation when the AI tool limiter refuses (pinned)', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await GET(request('?occupation=x') as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded. Try again later.' });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.searchOccupations).not.toHaveBeenCalled();
  });

  it('returns 400 when neither occupation nor code is provided', async () => {
    const res = await GET(request('') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Provide either ?occupation=keyword or ?code=XX-XXXX.XX',
    });
    expect(h.searchOccupations).not.toHaveBeenCalled();
  });

  it('returns 400 without O*NET when occupation is shorter than 2 characters', async () => {
    const res = await GET(request('?occupation=w') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Enter at least 2 characters to search occupations.',
    });
    expect(h.searchOccupations).not.toHaveBeenCalled();
  });

  it('returns 503 without a save when O*NET is unconfigured and the code is not a demo occupation', async () => {
    const res = await GET(request('?code=99-9999.99') as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error:
        'O*NET is not configured. Set ONET_API_KEY to look up this occupation code, or use a demo occupation from search.',
    });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('saves a skill_assessment for the caller on a demo occupation lookup', async () => {
    const res = await GET(request(`?code=${DEMO_CODE}&title=Software%20Developers`) as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.demo).toBe(true);
    expect(body.occupationCode).toBe(DEMO_CODE);
    expect(body.resultId).toBe('result-1');
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      USER_ID,
      'skill_assessment',
      `Skill mapper lookup (${DEMO_CODE})`,
      expect.stringContaining(DEMO_CODE),
    );
  });

  it('returns 200 with a null resultId when save throws (pinned)', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('save down'));
    const res = await GET(request(`?code=${DEMO_CODE}`) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).resultId).toBeNull();
    expect(h.captureApiError).toHaveBeenCalled();
  });

  it('currently echoes the inner error message on a 500 (pinned)', async () => {
    h.isOnetConfigured.mockReturnValue(true);
    h.getOccupationSkills.mockRejectedValue(new Error('ONET_UPSTREAM_SECRET'));
    const res = await GET(request('?code=15-9999.00') as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'ONET_UPSTREAM_SECRET' });
  });

  it('returns 500 Internal server error when getUser throws', async () => {
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await GET(request(`?code=${DEMO_CODE}`) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
  });
});
