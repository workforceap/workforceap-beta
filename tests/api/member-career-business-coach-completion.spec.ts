// @vitest-environment node
/**
 * POST /api/member/career-business-coach/completion leftover writes. Unsigned
 * is 401 before parse. Invalid JSON is 400 without a save. An empty
 * transcript currently 200 `{ ok: true, skipped: true }` without a save
 * (pinned). The caller id is the save owner. Staff email currently uses
 * the stored name and address (pinned). Save throw currently 500
 * `{ error: 'Failed to save transcript' }` without echoing upstream text.
 * Null-body 400 stays in member-route-null-body.spec.ts; the memory bucket
 * stays in member-llm-spend-bounds.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureUserInDb: vi.fn(),
  saveAIToolResult: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  updateCoachMemory: vi.fn(),
  findUnique: vi.fn(),
  getVoiceCoachTranscriptRecipients: vi.fn(),
  sendVoiceCoachTranscriptEmail: vi.fn(),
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
vi.mock('@/lib/email', () => ({
  getVoiceCoachTranscriptRecipients: h.getVoiceCoachTranscriptRecipients,
  sendVoiceCoachTranscriptEmail: h.sendVoiceCoachTranscriptEmail,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function'
        ? (arg as (tx: unknown) => unknown)(prisma)
        : Promise.all(arg as unknown[]);
    }),
    user: { findUnique: h.findUnique },
  },
}));

const { POST } = await import('@/app/api/member/career-business-coach/completion/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const TRANSCRIPT = [
  { role: 'agent', text: 'Tell me about a time you led a project.' },
  { role: 'user', text: 'I led a warehouse inventory project that cut errors by a third.' },
];

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/member/career-business-coach/completion', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
  );
}

describe('POST /api/member/career-business-coach/completion leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.saveAIToolResult.mockResolvedValue('result-1');
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.updateCoachMemory.mockResolvedValue(undefined);
    h.findUnique.mockResolvedValue({ fullName: 'Pat Rivera', email: 'pat@example.test' });
    h.getVoiceCoachTranscriptRecipients.mockReturnValue(['coach@workforceap.org']);
    h.sendVoiceCoachTranscriptEmail.mockResolvedValue({ ok: true });
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ transcript: TRANSCRIPT });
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

  it('currently 200-skips an empty transcript without a save', async () => {
    const res = await post({});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, skipped: true });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
    expect(h.sendVoiceCoachTranscriptEmail).not.toHaveBeenCalled();
  });

  it('currently has no member-quota 429 and still saves (pinned)', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await post({ transcript: TRANSCRIPT, sessionId: 'session-1' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, saved: true });
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      USER_ID,
      'career_counselor',
      'Career and business coach voice session',
      expect.stringContaining('I led a warehouse inventory project'),
    );
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(`coach-memory:${USER_ID}`);
    expect(h.updateCoachMemory).not.toHaveBeenCalled();
  });

  it('saves for the caller and currently emails the stored name and address', async () => {
    const res = await post({ transcript: TRANSCRIPT, sessionId: 'session-1' });
    expect(res.status).toBe(200);
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: { fullName: true, email: true },
    });
    expect(h.sendVoiceCoachTranscriptEmail).toHaveBeenCalledWith({
      to: ['coach@workforceap.org'],
      memberName: 'Pat Rivera',
      memberEmail: 'pat@example.test',
      coachLabel: 'Career and Business Coach',
      transcriptTurns: TRANSCRIPT,
      sessionId: 'session-1',
    });
  });

  it('still 200s when the staff email throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.sendVoiceCoachTranscriptEmail.mockRejectedValue(new Error('smtp down'));
    const res = await post({ transcript: TRANSCRIPT });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, saved: true });
    spy.mockRestore();
  });

  it('returns 500 without upstream text when save throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.saveAIToolResult.mockRejectedValue(new Error('db.internal:5432'));
    const res = await post({ transcript: TRANSCRIPT });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Failed to save transcript' });
    expect(text).not.toContain('db.internal');
    expect(h.sendVoiceCoachTranscriptEmail).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
