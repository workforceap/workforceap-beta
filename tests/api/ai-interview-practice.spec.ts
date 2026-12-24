// @vitest-environment node
/**
 * POST /api/ai/interview-practice spends an LLM call and persists questions
 * for the act-on-behalf subject. Unsigned is 401. Unconfigured AI is 503
 * before rate-limit. Over-quota is 429 before parse. Schema and
 * act-on-behalf refusal run before the model. Persist failures still 200.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ifAiUnconfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  saveAIToolResult: vi.fn(),
  resolveActOnBehalf: vi.fn(),
  prefillInterviewPractice: vi.fn(),
  getAICoachContext: vi.fn(),
  renderCoachContextForPrompt: vi.fn(),
  ensureUserInDb: vi.fn(),
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      }),
  },
}));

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
  prefillInterviewPractice: h.prefillInterviewPractice,
}));

vi.mock('@/lib/ai/aiCoachContext', () => ({
  getAICoachContext: h.getAICoachContext,
  renderCoachContextForPrompt: h.renderCoachContextForPrompt,
}));

const { POST } = await import('@/app/api/ai/interview-practice/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SUBJECT_ID = '550e8400-e29b-41d4-a716-446655440002';
const PARENT_ID = '550e8400-e29b-41d4-a716-446655440003';
const QUESTIONS = [
  {
    question: 'Tell me about a time you resolved a ticket backlog.',
    type: 'behavioral',
    tip: 'Use STAR.',
    starHint: 'Situation first.',
    exampleAnswer: 'I inherited a 200-ticket queue and cleared it in two weeks.',
  },
];
const validBody = { role: 'Help desk specialist' };

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/interview-practice', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/ai/interview-practice', () => {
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
    h.prefillInterviewPractice.mockResolvedValue({
      role: 'Help desk specialist',
      experienceLevel: 'mid',
      resumeContext: '',
    });
    h.getAICoachContext.mockResolvedValue({ member: { fullName: 'Pat Rivera' } });
    h.renderCoachContextForPrompt.mockReturnValue('COACH: practiced interviews last week');
    h.chatCompletion.mockResolvedValue(JSON.stringify(QUESTIONS));
    h.saveAIToolResult.mockResolvedValue({ id: 'r-1' });
    h.ensureUserInDb.mockResolvedValue(undefined);
  });

  it('returns 401 before AI-config when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(401);
    expect(h.ifAiUnconfigured).not.toHaveBeenCalled();
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
  });

  it('returns 503 before rate-limit when AI is unconfigured', async () => {
    h.ifAiUnconfigured.mockReturnValue(
      new Response(JSON.stringify({ error: 'unconfigured' }), { status: 503 }),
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
    expect(h.resolveActOnBehalf).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without calling the model', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 when role is missing', async () => {
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Role is required|Required/);
    expect(h.resolveActOnBehalf).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns act-on-behalf status before the model when the actor cannot run for that member', async () => {
    h.resolveActOnBehalf.mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
    const res = await POST(postRequest({ ...validBody, subjectMemberId: SUBJECT_ID }) as never);
    expect(res.status).toBe(403);
    expect(h.resolveActOnBehalf).toHaveBeenCalledWith(USER_ID, SUBJECT_ID);
    expect(h.prefillInterviewPractice).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('asks for the default 8 mid-level questions and saves for the subject', async () => {
    h.resolveActOnBehalf.mockResolvedValue({
      ok: true,
      subjectUserId: SUBJECT_ID,
      isOnBehalf: true,
      actorUserId: USER_ID,
      actorName: 'Pat Rivera',
    });
    const res = await POST(
      postRequest({ ...validBody, subjectMemberId: SUBJECT_ID, parentToolResultId: PARENT_ID }) as never,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.questions[0].question).toContain('ticket backlog');
    const [, userMsg] = h.chatCompletion.mock.calls[0][0];
    expect(userMsg.content).toContain('Generate 8 interview questions');
    expect(userMsg.content).toContain('mid-level (3-7 years experience)');
    expect(h.chatCompletion.mock.calls[0][0][0].content).toContain('regenerate with a different angle');
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      SUBJECT_ID,
      'interview_practice',
      'Help desk specialist (mid)',
      expect.stringContaining('ticket backlog'),
      expect.objectContaining({ actorUserId: USER_ID, parentToolResultId: PARENT_ID }),
    );
  });

  it('still 200s when save throws', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).questions).toHaveLength(1);
  });

  it('returns 500 when the model returns empty output', async () => {
    h.chatCompletion.mockResolvedValue('');
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'We could not generate a response. Please try again.' });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('returns 500 when the model JSON is not an array', async () => {
    h.chatCompletion.mockResolvedValue('{"question":"nope"}');
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Invalid response format' });
  });
});
