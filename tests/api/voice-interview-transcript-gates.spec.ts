// @vitest-environment node
/**
 * POST /api/member/voice-interview/transcript leftover gates. Unsigned is
 * 401 before parse. Invalid JSON is 400 without a save. An empty
 * transcript currently 200 `{ ok: true, skipped: true }` (pinned). A
 * too-short practice currently 200 `{ saved: false }` and still emails
 * staff (pinned). History save/retry stays in
 * voice-interview-transcript-history.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureUserInDb: vi.fn(),
  saveAIToolResult: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  updateCoachMemory: vi.fn(),
  existing: vi.fn(),
  persistEvent: vi.fn(),
  findUnique: vi.fn(),
  getVoiceCoachTranscriptRecipients: vi.fn(),
  sendVoiceCoachTranscriptEmail: vi.fn(),
  completeCareerOsInterviewActions: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
  tx: { value: null as unknown },
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/ensureUser', () => ({ ensureUserInDb: h.ensureUserInDb }));
vi.mock('@/lib/ai/saveResult', () => ({ saveAIToolResult: h.saveAIToolResult }));
vi.mock('@/lib/rate-limit', () => ({ checkAIToolRateLimit: h.checkAIToolRateLimit }));
vi.mock('@/lib/coach/memory', () => ({ updateCoachMemory: h.updateCoachMemory }));
vi.mock('@/lib/workflows/completeCareerOsActions', () => ({
  completeCareerOsInterviewActions: h.completeCareerOsInterviewActions,
}));
vi.mock('@/lib/email', () => ({
  getVoiceCoachTranscriptRecipients: h.getVoiceCoachTranscriptRecipients,
  sendVoiceCoachTranscriptEmail: h.sendVoiceCoachTranscriptEmail,
}));
vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: h.logAuditEvent }));
vi.mock('@/lib/events/track', () => ({ persistEvent: h.persistEvent }));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    aIToolResult: { findFirst: h.existing },
    memberEvent: { findFirst: vi.fn(async () => null) },
    user: { findUnique: h.findUnique },
  };
  h.tx.value = prisma;
  return {
    prisma: {
      ...prisma,
      $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
    },
  };
});

const { POST } = await import('@/app/api/member/voice-interview/transcript/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const PRACTICE = [
  { role: 'agent', text: 'Tell me about an outage you handled.' },
  { role: 'user', text: 'I reset the switch, checked the cabling and restored service within ten minutes.' },
];

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/member/voice-interview/transcript', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
  );
}

describe('POST /api/member/voice-interview/transcript leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.saveAIToolResult.mockResolvedValue('result-1');
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.updateCoachMemory.mockResolvedValue(undefined);
    h.existing.mockResolvedValue(null);
    h.persistEvent.mockResolvedValue(undefined);
    h.findUnique.mockResolvedValue({ fullName: 'Pat Rivera', email: 'pat@example.test' });
    h.getVoiceCoachTranscriptRecipients.mockReturnValue(['coach@workforceap.org']);
    h.sendVoiceCoachTranscriptEmail.mockResolvedValue({ ok: true });
    h.completeCareerOsInterviewActions.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ transcript: PRACTICE, sessionId: 'session-1' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('returns 400 without a save when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('currently 200-skips an empty transcript without a save or email', async () => {
    const res = await post({});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, skipped: true });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
    expect(h.sendVoiceCoachTranscriptEmail).not.toHaveBeenCalled();
  });

  it('currently emails a too-short practice that is not saved to history', async () => {
    const res = await post({
      transcript: [{ role: 'user', text: 'Hi' }],
      sessionId: 'session-1',
      role: 'Help Desk',
      interviewType: 'technical',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, saved: false, reason: 'too_short' });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
    expect(h.sendVoiceCoachTranscriptEmail).toHaveBeenCalledWith({
      to: ['coach@workforceap.org'],
      memberName: 'Pat Rivera',
      memberEmail: 'pat@example.test',
      coachLabel: 'Voice Interview (Help Desk)',
      transcriptTurns: [{ role: 'user', text: 'Hi' }],
      highlights: ['Interview type: technical'],
      sessionId: 'session-1',
    });
  });

  it('saves for the caller and currently emails the stored name and address', async () => {
    const res = await post({
      transcript: PRACTICE,
      sessionId: 'session-1',
      role: 'Help Desk',
      interviewType: 'technical',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, saved: true });
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      USER_ID,
      'interview_coach',
      'Voice interview (technical): Help Desk',
      expect.any(String),
      undefined,
      h.tx.value,
    );
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: { fullName: true, email: true },
    });
    expect(h.sendVoiceCoachTranscriptEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        memberName: 'Pat Rivera',
        memberEmail: 'pat@example.test',
      }),
    );
  });

  it('returns 500 without upstream text when save throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.saveAIToolResult.mockRejectedValue(new Error('db.internal:5432'));
    const res = await post({ transcript: PRACTICE, sessionId: 'session-1' });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Failed to save transcript' });
    expect(text).not.toContain('db.internal');
    expect(h.sendVoiceCoachTranscriptEmail).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
