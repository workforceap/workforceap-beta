// @vitest-environment node
/** A finished voice interview reaches AI history once, and only when it was real practice. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  save: vi.fn(),
  email: vi.fn(),
  existing: vi.fn(),
  persistEvent: vi.fn(),
  tx: { value: null as unknown },
}));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/auth/server', () => ({ getUser: vi.fn(async () => ({ id: 'member-1', email: 'pat@example.test' })) }));
vi.mock('@/lib/auth/ensureUser', () => ({ ensureUserInDb: vi.fn(async () => {}) }));
vi.mock('@/lib/ai/saveResult', () => ({ saveAIToolResult: h.save }));
vi.mock('@/lib/email', () => ({
  getVoiceCoachTranscriptRecipients: () => ['coach@workforceap.org'],
  sendVoiceCoachTranscriptEmail: h.email,
}));
vi.mock('@/lib/workflows/completeCareerOsActions', () => ({ completeCareerOsInterviewActions: vi.fn(async () => {}) }));
vi.mock('@/lib/coach/memory', () => ({ updateCoachMemory: vi.fn(async () => {}) }));
vi.mock('@/lib/rate-limit', () => ({ checkAIToolRateLimit: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/audit', () => ({ auditLog: vi.fn(async () => {}) }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/events/track', () => ({ persistEvent: h.persistEvent }));
vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    aIToolResult: { findFirst: h.existing },
    memberEvent: { findFirst: vi.fn(async () => null) },
    user: { findUnique: vi.fn(async () => ({ fullName: 'Pat Rivera', email: 'pat@example.test' })) },
  };
  h.tx.value = prisma;
  return { prisma: { ...prisma, $transaction: async (run: (tx: unknown) => unknown) => run(prisma) } };
});

import { POST } from '@/app/api/member/voice-interview/transcript/route';
import { buildVoiceInterviewRecord, parseInterviewSessionRecord } from '@/lib/ai/interviewSessionRecord';

const ANSWER = 'I reset the switch, checked the cabling and restored service within ten minutes.';
const post = async (transcript: unknown, extra: Record<string, unknown> = {}) => {
  const response = await POST(new Request('http://localhost/api/member/voice-interview/transcript', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'session-1', role: 'Help Desk', interviewType: 'technical', transcript, ...extra }),
  }) as never);
  return { status: response.status, body: await response.json() };
};
const practice = [
  { role: 'agent', text: 'Tell me about an outage you handled.' },
  { role: 'user', text: ANSWER },
];

beforeEach(() => {
  vi.clearAllMocks();
  h.existing.mockResolvedValue(null);
  h.save.mockResolvedValue('result-1');
  h.email.mockResolvedValue({ ok: true });
});

describe('POST /api/member/voice-interview/transcript history', () => {
  it('saves real practice for the signed-in member in the interview history format', async () => {
    expect(await post(practice)).toEqual({ status: 200, body: { ok: true, saved: true } });
    expect(h.save).toHaveBeenCalledExactlyOnceWith(
      'member-1', 'interview_coach', 'Voice interview (technical): Help Desk', expect.any(String),
      undefined, h.tx.value,
    );
    // Practice credit commits in the same transaction as the history row.
    expect(h.persistEvent).toHaveBeenCalledExactlyOnceWith(expect.anything(), h.tx.value);
    expect(parseInterviewSessionRecord(h.save.mock.calls[0]![3])).toEqual({ feedback: '', turns: practice });
    expect(h.email).toHaveBeenCalledOnce();
  });

  it('keeps a token exchange out of history, because history counts toward readiness', async () => {
    expect((await post([{ role: 'user', text: 'Hi' }])).body).toEqual({ ok: true, saved: false, reason: 'too_short' });
    expect(h.save).not.toHaveBeenCalled();
    expect(h.persistEvent).not.toHaveBeenCalled();
  });

  it('answers a retry of a saved session without a second row or email', async () => {
    h.existing.mockResolvedValue({ id: 'result-1' });
    expect((await post(practice)).body).toEqual({ ok: true, saved: true });
    expect(h.existing.mock.calls[0]![0].where).toEqual({
      userId: 'member-1', toolType: 'interview_coach', output: { contains: '"sessionId":"session-1"' },
    });
    expect(h.save).not.toHaveBeenCalled();
    expect(h.email).not.toHaveBeenCalled();
  });

  it('reports a failed save so the client can retry', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.save.mockRejectedValue(new Error('db down'));
    expect(await post(practice)).toEqual({ status: 500, body: { error: 'Failed to save transcript' } });
    expect(h.email).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('reports failure when practice credit cannot be recorded, so nothing is half saved', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.persistEvent.mockRejectedValueOnce(new Error('db down'));
    expect((await post(practice)).status).toBe(500);
    error.mockRestore();
  });

  it('still says saved when only the staff email fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.email.mockRejectedValue(new Error('smtp down'));
    expect(await post(practice)).toEqual({ status: 200, body: { ok: true, saved: true } });
    error.mockRestore();
  });

  it.each(['%', 'session_1', 'x'.repeat(65), 42, { a: 1 }])('never treats session id %j as a match for another session', async (sessionId) => {
    h.existing.mockResolvedValue({ id: 'someone-elses-session' });
    expect((await post(practice, { sessionId })).status).toBe(200);
    expect(h.existing).not.toHaveBeenCalled();
    expect(h.save).toHaveBeenCalledOnce();
  });
});

describe('interview session record', () => {
  it('stays readable when a very long interview is shortened', () => {
    const turns = Array.from({ length: 400 }, (_, i) => ({ role: 'user' as const, text: `Answer ${i}: ${ANSWER}` }));
    const raw = buildVoiceInterviewRecord({ sessionId: 's', role: 'r', interviewType: 'general', turns });
    const kept = parseInterviewSessionRecord(raw)!.turns;
    expect(kept.length).toBeGreaterThan(50);
    expect(kept[0]).toEqual(turns[0]);
    expect(raw.length).toBeLessThan(40_000);
  });

  it('reads typed interview coach sessions and leaves question lists alone', () => {
    expect(parseInterviewSessionRecord(JSON.stringify({
      answers: ['I stayed calm.'], questions: ['How do you handle stress?'], transcriptTurns: [], feedback: 'Good start.',
    }))).toEqual({
      feedback: 'Good start.',
      turns: [{ role: 'agent', text: 'How do you handle stress?' }, { role: 'user', text: 'I stayed calm.' }],
    });
    for (const other of ['[{"question":"Why us?"}]', '{"questions":[{"question":"Why us?"}]}', '1. Why us?', 'null']) {
      expect(parseInterviewSessionRecord(other)).toBeNull();
    }
  });
});
