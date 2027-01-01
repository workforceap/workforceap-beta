// @vitest-environment node
/**
 * POST /api/member/resume-coach/live-suggestions parses the in-progress voice
 * transcript. Unsigned is 401. Over-quota is 429 before parse. Invalid JSON is
 * 400. The parser is called with maxSuggestions 6.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  parseResumeCoachSuggestionsFromTranscript: vi.fn(),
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

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

vi.mock('@/lib/ai/parseResumeCoachSuggestions', () => ({
  parseResumeCoachSuggestionsFromTranscript: h.parseResumeCoachSuggestionsFromTranscript,
}));

const { POST } = await import('@/app/api/member/resume-coach/live-suggestions/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SUGGESTION = {
  original: 'Helped users',
  suggested: 'Resolved 40+ help-desk tickets per week',
  context: 'Quantify the ticket volume',
};
const TRANSCRIPT = [
  { speaker: 'agent', text: 'Quantify ticket volume instead of "helped users".' },
  { speaker: 'user', text: 'I closed about forty tickets a week.' },
];

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/member/resume-coach/live-suggestions', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/member/resume-coach/live-suggestions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.parseResumeCoachSuggestionsFromTranscript.mockResolvedValue([SUGGESTION]);
  });

  it('returns 401 before rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ transcript: TRANSCRIPT }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.parseResumeCoachSuggestionsFromTranscript).not.toHaveBeenCalled();
  });

  it('returns 429 before parse when the caller is over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest({ transcript: TRANSCRIPT }) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded. Please wait before trying again.' });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.parseResumeCoachSuggestionsFromTranscript).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without calling the parser', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.parseResumeCoachSuggestionsFromTranscript).not.toHaveBeenCalled();
  });

  it('returns 400 when transcript is not an array', async () => {
    const res = await POST(postRequest({ transcript: 'not-an-array' }) as never);
    expect(res.status).toBe(400);
    expect(h.parseResumeCoachSuggestionsFromTranscript).not.toHaveBeenCalled();
  });

  it('forwards the transcript with maxSuggestions 6', async () => {
    const res = await POST(postRequest({ transcript: TRANSCRIPT }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ suggestions: [SUGGESTION] });
    expect(h.parseResumeCoachSuggestionsFromTranscript).toHaveBeenCalledWith(TRANSCRIPT, {
      maxSuggestions: 6,
      maxAgentChars: 4000,
    });
  });

  it('parses an omitted transcript as an empty array', async () => {
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ suggestions: [SUGGESTION] });
    expect(h.parseResumeCoachSuggestionsFromTranscript).toHaveBeenCalledWith([], {
      maxSuggestions: 6,
      maxAgentChars: 4000,
    });
  });

  it('returns 500 when the parser throws', async () => {
    h.parseResumeCoachSuggestionsFromTranscript.mockRejectedValue(new Error('model down'));
    const res = await POST(postRequest({ transcript: TRANSCRIPT }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
