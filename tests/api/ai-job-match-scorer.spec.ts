// @vitest-environment node
/**
 * POST /api/ai/job-match-scorer spends an LLM call and may fetch a job URL.
 * Unsigned is 401. Unconfigured AI is 503 before rate-limit. Over-quota is
 * 429 before parse. Act-on-behalf refusal is before the model. Save
 * failures still 200. Omit-resume without prefill is 400 before
 * the model (never interpolates `undefined`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ifAiUnconfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  saveAIToolResult: vi.fn(),
  resolveActOnBehalf: vi.fn(),
  prefillJobMatchScorer: vi.fn(),
  honestNoResumeError: vi.fn(),
  getAICoachContext: vi.fn(),
  renderCoachContextForPrompt: vi.fn(),
  ensureUserInDb: vi.fn(),
  fetchPageText: vi.fn(),
  importJobsFromUrl: vi.fn(),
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

vi.mock('@/lib/auth/ensureUser', () => ({
  ensureUserInDb: h.ensureUserInDb,
}));

vi.mock('@/lib/ai/aiUnavailableResponse', () => ({
  ifAiUnconfigured: h.ifAiUnconfigured,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

vi.mock('@/lib/ai/groq', () => ({
  chatCompletion: h.chatCompletion,
  isAIConfigured: vi.fn(() => true),
}));

vi.mock('@/lib/ai/saveResult', () => ({
  saveAIToolResult: h.saveAIToolResult,
}));

vi.mock('@/lib/auth/actAsSubject', () => ({
  resolveActOnBehalf: h.resolveActOnBehalf,
}));

vi.mock('@/lib/ai/prefillFromMemberState', () => ({
  prefillJobMatchScorer: h.prefillJobMatchScorer,
  honestNoResumeError: h.honestNoResumeError,
}));

vi.mock('@/lib/ai/aiCoachContext', () => ({
  getAICoachContext: h.getAICoachContext,
  renderCoachContextForPrompt: h.renderCoachContextForPrompt,
}));

vi.mock('@/lib/ai/atsProviders', () => ({
  fetchPageText: h.fetchPageText,
  detectProvider: vi.fn(() => null),
  isKnownStructuredApiProvider: vi.fn(() => false),
  importJobsFromUrl: h.importJobsFromUrl,
}));

vi.mock('@/lib/ai/parseJob', () => ({
  sanitizeScrapedJobText: (text: string) => text,
}));

const { POST } = await import('@/app/api/ai/job-match-scorer/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SUBJECT_ID = '550e8400-e29b-41d4-a716-446655440002';
const PARENT_ID = '550e8400-e29b-41d4-a716-446655440003';

const RESUME =
  'Pat Rivera\nHelp desk specialist with five years supporting Windows, Active Directory, and ticket queues in healthcare IT. Trained three new hires on the queue.';

const JOB_DESCRIPTION =
  'Help desk specialist for a healthcare clinic. Need Windows, Active Directory, and ticket-queue experience. Austin and Dallas coverage.';

const MODEL_OUTPUT = `MATCH SCORE: 62%

STRENGTHS:
• Ticket queue experience in healthcare IT
• Windows and Active Directory support

GAPS TO ADDRESS:
• No ServiceNow listed on the resume

QUICK WINS:
• Add ticket-volume numbers from the last role`;

const validBody = {
  resume: RESUME,
  jobDescription: JOB_DESCRIPTION,
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/job-match-scorer', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/ai/job-match-scorer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.ifAiUnconfigured.mockReturnValue(null);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.resolveActOnBehalf.mockResolvedValue({
      ok: true,
      subjectUserId: USER_ID,
      isOnBehalf: false,
      actorUserId: USER_ID,
      actorName: 'Pat Rivera',
    });
    h.getAICoachContext.mockResolvedValue({ member: { fullName: 'Pat Rivera' } });
    h.renderCoachContextForPrompt.mockReturnValue('COACH: practiced interviews last week');
    h.chatCompletion.mockResolvedValue(MODEL_OUTPUT);
    h.saveAIToolResult.mockResolvedValue({ id: 'r-1' });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.prefillJobMatchScorer.mockResolvedValue({ resume: '', jobTarget: null });
    h.honestNoResumeError.mockReturnValue({
      error: 'We need a resume to tailor this for you. Upload one at /dashboard/resume, then come back.',
      status: 400,
    });
    h.fetchPageText.mockResolvedValue({ error: 'blocked' });
    h.importJobsFromUrl.mockResolvedValue({ jobs: [], errors: [] });
  });

  it('returns 401 before AI-config when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(401);
    expect(h.ifAiUnconfigured).not.toHaveBeenCalled();
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 503 before rate-limit when AI is unconfigured', async () => {
    h.ifAiUnconfigured.mockReturnValue(
      new Response(JSON.stringify({ error: 'unconfigured', code: 'ai_unconfigured' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(503);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 429 before parse when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: 'Rate limit exceeded. Please try again in a few minutes.',
    });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.resolveActOnBehalf).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without calling the model', async () => {
    const res = await POST(
      new Request('http://localhost/api/ai/job-match-scorer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      }) as never,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 when resume is shorter than 100 characters', async () => {
    const res = await POST(postRequest({ ...validBody, resume: 'too short' }) as never);
    expect(res.status).toBe(400);
    expect(h.prefillJobMatchScorer).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 when neither job description nor job URL is provided', async () => {
    const res = await POST(postRequest({ resume: RESUME }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Please provide either a job description or a job URL',
    });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 for a javascript: jobUrl without fetching or calling the model', async () => {
    const res = await POST(
      postRequest({ resume: RESUME, jobUrl: 'javascript:alert(1)' }) as never,
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/public HTTP\(S\) job posting URL|valid URL/i);
    expect(h.fetchPageText).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 for a loopback jobUrl without fetching', async () => {
    const res = await POST(
      postRequest({ resume: RESUME, jobUrl: 'http://127.0.0.1/jobs/help-desk' }) as never,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Please enter a public HTTP(S) job posting URL',
    });
    expect(h.fetchPageText).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns act-on-behalf status before the model when the actor cannot run for that member', async () => {
    h.resolveActOnBehalf.mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
    const res = await POST(
      postRequest({ ...validBody, subjectMemberId: SUBJECT_ID }) as never,
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.resolveActOnBehalf).toHaveBeenCalledWith(USER_ID, SUBJECT_ID);
    expect(h.chatCompletion).not.toHaveBeenCalled();
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('returns 400 when prefill is requested but no stored resume exists', async () => {
    const res = await POST(
      postRequest({ jobDescription: JOB_DESCRIPTION, prefill: true }) as never,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'We need a resume to tailor this for you. Upload one at /dashboard/resume, then come back.',
    });
    expect(h.prefillJobMatchScorer).toHaveBeenCalledWith(USER_ID);
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it.each([{}, { prefill: false }])('returns 400 without calling the model when resume is omitted and prefill is off (%o)', async (extra: Record<string, unknown>) => {
    const res = await POST(postRequest({ jobDescription: JOB_DESCRIPTION, ...extra }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Resume must be at least 100 characters' });
    expect(h.prefillJobMatchScorer).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('interpolates job description, resume and coach context; threads parentToolResultId', async () => {
    const res = await POST(
      postRequest({
        ...validBody,
        jobDescription: `${JOB_DESCRIPTION} Austin & Dallas.`,
        parentToolResultId: PARENT_ID,
      }) as never,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.output).toContain('MATCH SCORE: 62%');
    expect(body.parsed.matchScore).toBe(62);
    expect(body.parsed.gaps[0]).toContain('ServiceNow');
    const [messages] = h.chatCompletion.mock.calls[0];
    expect(messages[0].content).toContain('COACH: practiced interviews last week');
    expect(messages[0].content).toContain('regenerate from a prior match score');
    expect(messages[1].content).toContain('Austin & Dallas.');
    expect(messages[1].content).toContain(RESUME);
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      USER_ID,
      'job_match_scorer',
      expect.stringContaining('Help desk specialist'),
      MODEL_OUTPUT,
      expect.objectContaining({
        actorUserId: USER_ID,
        parentToolResultId: PARENT_ID,
      }),
    );
  });

  it('still 200s when save throws', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).parsed.matchScore).toBe(62);
  });

  it('returns 500 when the model returns empty output', async () => {
    h.chatCompletion.mockResolvedValue('');
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'We could not generate a response. Please try again.',
    });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });
});
