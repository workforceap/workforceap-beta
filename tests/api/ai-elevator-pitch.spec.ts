// @vitest-environment node
/**
 * POST /api/ai/elevator-pitch spends an LLM call, emails the subject, and
 * may BCC voice-coach ops. Unsigned is 401. Unconfigured AI is 503 before
 * rate-limit. Over-quota is 429 before parse. Act-on-behalf refusal is
 * before the model. Persist failures still 200. A body `to` is ignored.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ifAiUnconfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  saveAIToolResult: vi.fn(),
  resolveActOnBehalf: vi.fn(),
  prefillElevatorPitch: vi.fn(),
  loadCoachContextBlock: vi.fn(),
  ensureUserInDb: vi.fn(),
  findUser: vi.fn(),
  getVoiceCoachTranscriptRecipients: vi.fn(),
  sendElevatorSpeechEmail: vi.fn(),
  sendVoiceCoachArtifactEmail: vi.fn(),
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
  prefillElevatorPitch: h.prefillElevatorPitch,
}));

vi.mock('@/lib/ai/coachContextBlock', () => ({
  loadCoachContextBlock: h.loadCoachContextBlock,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: { user: { findUnique: typeof h.findUser } }) => unknown) =>
      fn({ user: { findUnique: h.findUser } })),
  },
}));

vi.mock('@/lib/email', () => ({
  getVoiceCoachTranscriptRecipients: h.getVoiceCoachTranscriptRecipients,
  sendElevatorSpeechEmail: h.sendElevatorSpeechEmail,
  sendVoiceCoachArtifactEmail: h.sendVoiceCoachArtifactEmail,
}));

const { POST } = await import('@/app/api/ai/elevator-pitch/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SUBJECT_ID = '550e8400-e29b-41d4-a716-446655440002';
const CALLER_EMAIL = 'pat@example.test';
const SUBJECT_EMAIL = 'ada@example.test';
const PITCH =
  'I am Pat Rivera, a help desk specialist who keeps healthcare clinics running. I excel at Windows, Active Directory, and ticket queues, and I want to bring that calm support to a clinic that needs reliable IT.';
const validBody = {
  name: 'Pat Rivera',
  targetRole: 'Help desk specialist',
  strengths: 'Windows and Active Directory',
  industry: 'healthcare IT',
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/elevator-pitch', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/ai/elevator-pitch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
    h.prefillElevatorPitch.mockResolvedValue({ name: '', targetRole: '', strengths: '', certifications: '', industry: '' });
    h.loadCoachContextBlock.mockResolvedValue('\n\nCOACH: practiced interviews last week');
    h.chatCompletion.mockResolvedValue(PITCH);
    h.saveAIToolResult.mockResolvedValue({ id: 'r-1' });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.findUser.mockResolvedValue({ fullName: 'Pat Rivera', email: CALLER_EMAIL });
    h.getVoiceCoachTranscriptRecipients.mockReturnValue(['ops@example.test']);
    h.sendElevatorSpeechEmail.mockResolvedValue({ ok: true });
    h.sendVoiceCoachArtifactEmail.mockResolvedValue({ ok: true });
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

  it('returns 413 when the serialized body is over 32KB', async () => {
    const res = await POST(postRequest({ ...validBody, strengths: 'x'.repeat(40_000) }) as never);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Input too large' });
    expect(h.resolveActOnBehalf).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 when name and target role stay blank after prefill', async () => {
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Name and target role are required/);
    expect(h.prefillElevatorPitch).toHaveBeenCalledWith(USER_ID);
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

  it('saves and emails the subject, ignoring a body `to`', async () => {
    h.resolveActOnBehalf.mockResolvedValue({
      ok: true,
      subjectUserId: SUBJECT_ID,
      isOnBehalf: true,
      actorUserId: USER_ID,
      actorName: 'Pat Rivera',
    });
    h.findUser.mockResolvedValue({ fullName: 'Ada Member', email: SUBJECT_EMAIL });
    const res = await POST(
      postRequest({ ...validBody, subjectMemberId: SUBJECT_ID, to: 'attacker@evil.test' }) as never,
    );
    expect(res.status).toBe(200);
    expect((await res.json()).pitch).toContain('help desk specialist');
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      SUBJECT_ID,
      'career_counselor',
      'AI elevator speech for Help desk specialist',
      expect.stringContaining('help desk specialist'),
      expect.objectContaining({ actorUserId: USER_ID }),
    );
    expect(h.sendElevatorSpeechEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: SUBJECT_EMAIL, pitch: expect.any(String) }),
    );
    expect(h.sendElevatorSpeechEmail.mock.calls[0][0].to).not.toBe('attacker@evil.test');
    expect(h.sendVoiceCoachArtifactEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: ['ops@example.test'], artifactBody: expect.any(String) }),
    );
  });

  it('retries once when the first pitch is under 25 words', async () => {
    h.chatCompletion
      .mockResolvedValueOnce('My name is Pat.')
      .mockResolvedValueOnce(PITCH);
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    expect(h.chatCompletion).toHaveBeenCalledTimes(2);
    expect((await res.json()).pitch).toContain('healthcare clinics');
  });

  it('still 200s and emails the member when save throws', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).pitch).toContain('help desk specialist');
    expect(h.sendVoiceCoachArtifactEmail).not.toHaveBeenCalled();
    expect(h.sendElevatorSpeechEmail).toHaveBeenCalled();
  });

  it('returns 500 when the model returns empty output', async () => {
    h.chatCompletion.mockResolvedValue('');
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Could not generate pitch. Try again.' });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('returns 500 when the model throws', async () => {
    h.chatCompletion.mockRejectedValue(new Error('provider down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'We could not generate your pitch just now. Please try again in a moment.',
    });
  });
});
