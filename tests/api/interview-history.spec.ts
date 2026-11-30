// @vitest-environment node
/**
 * GET /api/interview/history returns the caller's interview_coach output
 * (answers + transcript). POST spends an LLM call, saves as interview_coach
 * for the caller only, and emails hardcoded default inboxes plus every
 * admin/super_admin address (pinned). Unsigned is 401. The first rate-limit
 * is before parse. Save failures currently 500 (pinned; unlike most AI tools).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  claudeChat: vi.fn(),
  saveAIToolResult: vi.fn(),
  ensureUserInDb: vi.fn(),
  updateCoachMemory: vi.fn(),
  findManyResults: vi.fn(),
  userFindUnique: vi.fn(),
  userFindMany: vi.fn(),
  sendVoiceInterviewTranscriptEmail: vi.fn(),
  captureApiError: vi.fn(),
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

vi.mock('@/lib/ai/anthropicChat', () => ({
  claudeChat: h.claudeChat,
}));

vi.mock('@/lib/ai/saveResult', () => ({
  saveAIToolResult: h.saveAIToolResult,
}));

vi.mock('@/lib/auth/ensureUser', () => ({
  ensureUserInDb: h.ensureUserInDb,
}));

vi.mock('@/lib/coach/memory', () => ({
  updateCoachMemory: h.updateCoachMemory,
}));

vi.mock('@/lib/email', () => ({
  sendVoiceInterviewTranscriptEmail: h.sendVoiceInterviewTranscriptEmail,
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    aIToolResult: { findMany: h.findManyResults },
    user: { findUnique: h.userFindUnique, findMany: h.userFindMany },
  },
}));

const { GET, POST } = await import('@/app/api/interview/history/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SESSION_ID = '550e8400-e29b-41d4-a716-446655440010';
const RESULT_ID = '550e8400-e29b-41d4-a716-446655440011';
const CREATED_AT = new Date('2026-11-01T12:00:00.000Z');
const FEEDBACK = 'Overall: clear ticket stories. Strengths: volume. Improve: STAR. Next: quantify.';

const validBody = {
  sessionId: SESSION_ID,
  role: 'Help desk specialist',
  interviewType: 'behavioral',
  questions: ['Tell me about a ticket you closed under pressure.'],
  answers: ['I closed a printer outage for a clinic before opening hours.'],
  transcriptTurns: [
    { role: 'agent', text: 'Tell me about a ticket you closed under pressure.' },
    { role: 'user', text: 'I closed a printer outage for a clinic before opening hours.' },
  ],
};

function getRequest(limit?: string) {
  const url = new URL('http://localhost/api/interview/history');
  if (limit !== undefined) url.searchParams.set('limit', limit);
  return new Request(url);
}

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/interview/history', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('GET /api/interview/history', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.findManyResults.mockResolvedValue([
      {
        id: RESULT_ID,
        inputSummary: 'behavioral interview feedback for Help desk specialist',
        output: JSON.stringify({
          role: 'Help desk specialist',
          interviewType: 'behavioral',
          feedback: FEEDBACK,
          questions: ['Tell me about a ticket you closed under pressure.'],
          answers: ['I closed a printer outage for a clinic before opening hours.'],
          sessionId: SESSION_ID,
          transcriptTurns: validBody.transcriptTurns,
        }),
        createdAt: CREATED_AT,
      },
      {
        id: 'broken',
        inputSummary: 'not json',
        output: 'not-json',
        createdAt: CREATED_AT,
      },
    ]);
  });

  it('returns 401 without reading results when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findManyResults).not.toHaveBeenCalled();
  });

  it('loads interview_coach rows for the caller userId and includes answers + transcript', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(h.findManyResults).toHaveBeenCalledWith({
      where: { userId: USER_ID, toolType: 'interview_coach' },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: { id: true, inputSummary: true, output: true, createdAt: true },
    });
    expect(await res.json()).toEqual({
      sessions: [
        {
          id: RESULT_ID,
          createdAt: CREATED_AT.toISOString(),
          role: 'Help desk specialist',
          interviewType: 'behavioral',
          feedback: FEEDBACK,
          questions: ['Tell me about a ticket you closed under pressure.'],
          answers: ['I closed a printer outage for a clinic before opening hours.'],
          sessionId: SESSION_ID,
          transcriptTurns: validBody.transcriptTurns,
        },
      ],
    });
  });

  it('clamps take at 50', async () => {
    const res = await GET(getRequest('999') as never);
    expect(res.status).toBe(200);
    expect(h.findManyResults.mock.calls[0][0].take).toBe(50);
  });

  it('currently passes a negative limit through as take (pinned)', async () => {
    const res = await GET(getRequest('-5') as never);
    expect(res.status).toBe(200);
    expect(h.findManyResults.mock.calls[0][0].take).toBe(-5);
  });

  it('returns 500 when the result read throws', async () => {
    h.findManyResults.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('POST /api/interview/history', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.claudeChat.mockResolvedValue(FEEDBACK);
    h.saveAIToolResult.mockResolvedValue({ id: RESULT_ID });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.updateCoachMemory.mockResolvedValue(undefined);
    h.userFindUnique.mockResolvedValue({ fullName: 'Pat Rivera', email: 'pat@example.test' });
    h.userFindMany.mockResolvedValue([{ email: 'admin@org.test' }]);
    h.sendVoiceInterviewTranscriptEmail.mockResolvedValue({ ok: true });
    delete process.env.VOICE_INTERVIEW_TRANSCRIPT_EMAILS;
  });

  it('returns 401 before rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(401);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.claudeChat).not.toHaveBeenCalled();
  });

  it('returns 429 before parse when the first quota check fails', async () => {
    h.checkAIToolRateLimit.mockResolvedValueOnce({ success: false });
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded. Please try again later.' });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledTimes(1);
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.claudeChat).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without the second rate-limit or model', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledTimes(1);
    expect(h.claudeChat).not.toHaveBeenCalled();
  });

  it('returns 429 after parse when the second quota check fails', async () => {
    h.checkAIToolRateLimit
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false });
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded. Please try again in an hour.' });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledTimes(2);
    expect(h.claudeChat).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...validBody, sessionId: '' }, 'sessionId is required'],
    [{ ...validBody, role: '  ' }, 'role is required'],
    [{ ...validBody, interviewType: 'case' }, 'interviewType must be Technical, Behavioral, or General'],
    [{ ...validBody, answers: [] }, 'answers are required'],
  ])('returns 400 for invalid fields without calling the model', async (body, error) => {
    const res = await POST(postRequest(body) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    expect(h.claudeChat).not.toHaveBeenCalled();
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('interpolates role/type/answers, saves as interview_coach for the caller, and emails default + admin inboxes', async () => {
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ feedback: FEEDBACK });
    expect(h.claudeChat).toHaveBeenCalledWith(
      'You are an interview coach. Provide concise, actionable feedback with clear strengths and improvements.',
      expect.stringContaining('Role: Help desk specialist'),
      { maxTokens: 900, temperature: 0.3 },
    );
    const userPrompt = h.claudeChat.mock.calls[0][1] as string;
    expect(userPrompt).toContain('Interview type: behavioral');
    expect(userPrompt).toContain('Tell me about a ticket you closed under pressure.');
    expect(userPrompt).toContain('I closed a printer outage for a clinic before opening hours.');
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      USER_ID,
      'interview_coach',
      'behavioral interview feedback for Help desk specialist',
      expect.stringContaining(SESSION_ID),
    );
    const saved = JSON.parse(h.saveAIToolResult.mock.calls[0][3] as string);
    expect(saved.answers).toEqual(validBody.answers);
    expect(saved.transcriptTurns).toEqual(validBody.transcriptTurns);
    expect(h.userFindMany).toHaveBeenCalledWith({
      where: { profile: { is: { role: { in: ['admin', 'super_admin'] } } } },
      select: { email: true },
      take: 100,
    });
    expect(h.sendVoiceInterviewTranscriptEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        memberName: 'Pat Rivera',
        memberEmail: 'pat@example.test',
        role: 'Help desk specialist',
        interviewType: 'behavioral',
        sessionId: SESSION_ID,
        feedback: FEEDBACK,
        transcriptTurns: validBody.transcriptTurns,
      }),
    );
    const recipients = h.sendVoiceInterviewTranscriptEmail.mock.calls[0][0].to as string[];
    expect(recipients).toEqual(
      expect.arrayContaining([
        'Michael.brown@workforceap.org',
        'michael.brown2@workforceap.org',
        'interviews@workforceap.org',
        'admin@org.test',
      ]),
    );
  });

  it('still 200s when the transcript email throws', async () => {
    h.sendVoiceInterviewTranscriptEmail.mockRejectedValue(new Error('smtp down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ feedback: FEEDBACK });
    expect(h.captureApiError).toHaveBeenCalled();
  });

  it('currently 500s when save throws (pinned; unlike most AI tools)', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to generate feedback' });
    expect(h.sendVoiceInterviewTranscriptEmail).not.toHaveBeenCalled();
  });

  it('returns 500 Failed to generate feedback when the model returns empty', async () => {
    h.claudeChat.mockResolvedValue(null);
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to generate feedback' });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });
});
