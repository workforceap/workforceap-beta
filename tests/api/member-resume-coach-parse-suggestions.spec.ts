// @vitest-environment node
/**
 * POST /api/member/resume-coach/parse-suggestions persists the transcript as
 * resume_rewriter for the caller and emails voice-coach recipients. Unsigned
 * is 401. Empty transcript is 200 without the parser. There is currently no
 * member-quota 429 on this route (pinned; memory updates use a separate
 * bucket). Save and email failures still 200.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  parseResumeCoachSuggestionsFromTranscript: vi.fn(),
  ensureUserInDb: vi.fn(),
  saveAIToolResult: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  updateCoachMemory: vi.fn(),
  userFindUnique: vi.fn(),
  getVoiceCoachTranscriptRecipients: vi.fn(),
  sendVoiceCoachTranscriptEmail: vi.fn(),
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

vi.mock('@/lib/ai/parseResumeCoachSuggestions', () => ({
  normalizeResumeCoachTranscript: (
    input: Array<{ speaker?: string; text?: string }>,
  ) =>
    input
      .map((turn) => ({
        speaker: turn.speaker === 'agent' ? 'agent' : 'user',
        text: typeof turn.text === 'string' ? turn.text.trim() : '',
      }))
      .filter((turn) => turn.text.length > 0),
  parseResumeCoachSuggestionsFromTranscript: h.parseResumeCoachSuggestionsFromTranscript,
}));

vi.mock('@/lib/auth/ensureUser', () => ({
  ensureUserInDb: h.ensureUserInDb,
}));

vi.mock('@/lib/ai/saveResult', () => ({
  saveAIToolResult: h.saveAIToolResult,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

vi.mock('@/lib/coach/memory', () => ({
  updateCoachMemory: h.updateCoachMemory,
}));

vi.mock('@/lib/email', () => ({
  getVoiceCoachTranscriptRecipients: h.getVoiceCoachTranscriptRecipients,
  sendVoiceCoachTranscriptEmail: h.sendVoiceCoachTranscriptEmail,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    user: { findUnique: h.userFindUnique },
  },
}));

const { POST } = await import('@/app/api/member/resume-coach/parse-suggestions/route');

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
  return new Request('http://localhost/api/member/resume-coach/parse-suggestions', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/member/resume-coach/parse-suggestions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.parseResumeCoachSuggestionsFromTranscript.mockResolvedValue([SUGGESTION]);
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.saveAIToolResult.mockResolvedValue({ id: 'r-1' });
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.updateCoachMemory.mockResolvedValue(undefined);
    h.userFindUnique.mockResolvedValue({ fullName: 'Pat Rivera', email: 'pat@example.test' });
    h.getVoiceCoachTranscriptRecipients.mockReturnValue(['coach@workforceap.org']);
    h.sendVoiceCoachTranscriptEmail.mockResolvedValue({ ok: true });
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ transcript: TRANSCRIPT }) as never);
    expect(res.status).toBe(401);
    expect(h.parseResumeCoachSuggestionsFromTranscript).not.toHaveBeenCalled();
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without calling the parser', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.parseResumeCoachSuggestionsFromTranscript).not.toHaveBeenCalled();
  });

  it('returns empty suggestions without the parser when the transcript is missing', async () => {
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ suggestions: [] });
    expect(h.parseResumeCoachSuggestionsFromTranscript).not.toHaveBeenCalled();
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('currently has no member-quota 429 and still parses (pinned)', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest({ transcript: TRANSCRIPT }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ suggestions: [SUGGESTION], saved: true });
    expect(h.parseResumeCoachSuggestionsFromTranscript).toHaveBeenCalledWith(TRANSCRIPT);
    expect(h.updateCoachMemory).not.toHaveBeenCalled();
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(`coach-memory:${USER_ID}`);
  });

  it('saves as resume_rewriter for the caller and emails voice-coach recipients', async () => {
    const res = await POST(postRequest({ transcript: TRANSCRIPT }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ suggestions: [SUGGESTION], saved: true });
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      USER_ID,
      'resume_rewriter',
      'Resume Helper voice session (1 suggestion)',
      expect.stringContaining('Replace "Helped users" with "Resolved 40+ help-desk tickets per week"'),
    );
    const output = h.saveAIToolResult.mock.calls[0][3] as string;
    expect(output).toContain('I closed about forty tickets a week.');
    expect(h.sendVoiceCoachTranscriptEmail).toHaveBeenCalledWith({
      to: ['coach@workforceap.org'],
      memberName: 'Pat Rivera',
      memberEmail: 'pat@example.test',
      coachLabel: 'Resume Coach',
      transcriptTurns: [
        { role: 'agent', text: TRANSCRIPT[0].text },
        { role: 'user', text: TRANSCRIPT[1].text },
      ],
      highlights: [
        'Replace "Helped users" with "Resolved 40+ help-desk tickets per week". Why: Quantify the ticket volume',
      ],
    });
  });

  it('still returns suggestions when save throws, but does not claim it saved', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({ transcript: TRANSCRIPT }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ suggestions: [SUGGESTION], saved: false });
    expect(h.sendVoiceCoachTranscriptEmail).not.toHaveBeenCalled();
  });

  it('still 200s when the transcript email throws', async () => {
    h.sendVoiceCoachTranscriptEmail.mockRejectedValue(new Error('smtp down'));
    const res = await POST(postRequest({ transcript: TRANSCRIPT }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ suggestions: [SUGGESTION], saved: true });
  });

  it('returns 500 when the parser throws', async () => {
    h.parseResumeCoachSuggestionsFromTranscript.mockRejectedValue(new Error('model down'));
    const res = await POST(postRequest({ transcript: TRANSCRIPT }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });
});
