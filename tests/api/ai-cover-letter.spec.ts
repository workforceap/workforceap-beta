// @vitest-environment node
/**
 * POST /api/ai/cover-letter spends an LLM call and saves a cover_letter
 * result. Unsigned is 401. Unconfigured AI is 503 before rate-limit.
 * Over-quota is 429 before parse. Act-on-behalf refusal is before the
 * model. Persist failures still 200. Coach-context throw still spends.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ifAiUnconfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  saveAIToolResult: vi.fn(),
  resolveActOnBehalf: vi.fn(),
  prefillCoverLetter: vi.fn(),
  honestNoResumeError: vi.fn(),
  getAICoachContext: vi.fn(),
  renderCoachContextForPrompt: vi.fn(),
  ensureUserInDb: vi.fn(),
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
  prefillCoverLetter: h.prefillCoverLetter,
  honestNoResumeError: h.honestNoResumeError,
}));

vi.mock('@/lib/ai/aiCoachContext', () => ({
  getAICoachContext: h.getAICoachContext,
  renderCoachContextForPrompt: h.renderCoachContextForPrompt,
}));

const { POST } = await import('@/app/api/ai/cover-letter/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SUBJECT_ID = '550e8400-e29b-41d4-a716-446655440002';
const CALLER_EMAIL = 'pat@example.test';
const RESUME =
  'Pat Rivera — help desk specialist. Five years of Windows, Active Directory, and ticket queues in healthcare clinics.';
const JOB_DESCRIPTION =
  'Clinic help desk role supporting Windows workstations, Active Directory, and patient-facing ticket queues.';
const LETTER =
  'Dear Hiring Manager,\n\nI am Pat Rivera, a help desk specialist who keeps healthcare clinics running. I would like to bring that calm support to your team.\n\nSincerely,\nPat Rivera';
const validBody = {
  resume: RESUME,
  jobDescription: JOB_DESCRIPTION,
  companyName: 'Example Clinic',
  tone: 'formal' as const,
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/cover-letter', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : {
          body: typeof body === 'string' ? body : JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        }),
  });
}

describe('POST /api/ai/cover-letter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID, email: CALLER_EMAIL });
    h.ifAiUnconfigured.mockReturnValue(null);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.resolveActOnBehalf.mockResolvedValue({
      ok: true,
      subjectUserId: USER_ID,
      isOnBehalf: false,
      actorUserId: USER_ID,
      actorName: 'Pat Rivera',
    });
    h.prefillCoverLetter.mockResolvedValue({ resume: '', jobTarget: null, companyName: null });
    h.honestNoResumeError.mockReturnValue({
      error: 'We need a resume to tailor this for you. Upload one at /dashboard/resume, then come back.',
      status: 400,
    });
    h.getAICoachContext.mockResolvedValue({});
    h.renderCoachContextForPrompt.mockReturnValue('COACH: practiced interviews last week');
    h.chatCompletion.mockResolvedValue(LETTER);
    h.saveAIToolResult.mockResolvedValue({ id: 'r-1' });
    h.ensureUserInDb.mockResolvedValue(undefined);
  });

  it('returns 401 before AI-config when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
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
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 when resume stays short without prefill', async () => {
    const res = await POST(postRequest({ jobDescription: JOB_DESCRIPTION }) as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/resume|prefill/i);
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns act-on-behalf status before the model when the actor cannot run for that member', async () => {
    h.resolveActOnBehalf.mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
    const res = await POST(postRequest({ ...validBody, subjectMemberId: SUBJECT_ID }) as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.resolveActOnBehalf).toHaveBeenCalledWith(USER_ID, SUBJECT_ID);
    expect(h.chatCompletion).not.toHaveBeenCalled();
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('saves a cover_letter for the subject and interpolates company plus resume', async () => {
    h.resolveActOnBehalf.mockResolvedValue({
      ok: true,
      subjectUserId: SUBJECT_ID,
      isOnBehalf: true,
      actorUserId: USER_ID,
      actorName: 'Pat Rivera',
    });
    const res = await POST(postRequest({ ...validBody, subjectMemberId: SUBJECT_ID }) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).output).toContain('help desk specialist');
    expect(h.chatCompletion).toHaveBeenCalledWith(
      [
        expect.objectContaining({ role: 'system' }),
        expect.objectContaining({
          role: 'user',
          content: expect.stringContaining('Example Clinic'),
        }),
      ],
      { maxTokens: 1500, temperature: 0.7 },
    );
    expect(h.chatCompletion.mock.calls[0][0][1].content).toContain(RESUME);
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      SUBJECT_ID,
      'cover_letter',
      expect.stringContaining('Example Clinic'),
      LETTER,
      expect.objectContaining({ actorUserId: USER_ID, actorName: 'Pat Rivera' }),
    );
  });

  it('still 200s and spends the model when coach context throws (pinned)', async () => {
    h.getAICoachContext.mockRejectedValue(new Error('coach down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    expect(h.chatCompletion).toHaveBeenCalled();
    expect((await res.json()).output).toContain('help desk specialist');
  });

  it('still 200s when save throws', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).output).toContain('help desk specialist');
  });

  it('returns 500 when the model returns empty output', async () => {
    h.chatCompletion.mockResolvedValue('');
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'We could not generate a response. Please try again.' });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('returns 500 when the model throws', async () => {
    h.chatCompletion.mockRejectedValue(new Error('provider down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'We could not generate your cover letter just now. Please try again in a moment.',
    });
  });

  it('returns 500 Internal server error when getUser throws', async () => {
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
  });
});
