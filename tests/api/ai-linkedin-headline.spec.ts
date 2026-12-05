// @vitest-environment node
/**
 * POST /api/ai/linkedin-headline spends an LLM call and persists up to five
 * headlines for the act-on-behalf subject. Unsigned is 401. Unconfigured AI
 * is 503 before rate-limit. Over-quota is 429 before parse. Omitted role
 * currently still spends the model (pinned). Persist failures still 200.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ifAiUnconfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  saveAIToolResult: vi.fn(),
  resolveActOnBehalf: vi.fn(),
  prefillLinkedInHeadline: vi.fn(),
  loadCoachContextBlock: vi.fn(),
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
  prefillLinkedInHeadline: h.prefillLinkedInHeadline,
}));

vi.mock('@/lib/ai/coachContextBlock', () => ({
  loadCoachContextBlock: h.loadCoachContextBlock,
}));

const { POST } = await import('@/app/api/ai/linkedin-headline/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SUBJECT_ID = '550e8400-e29b-41d4-a716-446655440002';
const HEADLINES = [
  'Help desk specialist | Healthcare IT',
  'Windows and Active Directory support',
  'Calm ticket-queue owner',
];
const validBody = { role: 'Help desk specialist', keySkills: 'Windows, Active Directory' };

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/linkedin-headline', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/ai/linkedin-headline', () => {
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
    h.prefillLinkedInHeadline.mockResolvedValue({ targetRole: '', strengths: '' });
    h.loadCoachContextBlock.mockResolvedValue('\n\nCOACH: practiced interviews last week');
    h.chatCompletion.mockResolvedValue(JSON.stringify(HEADLINES));
    h.saveAIToolResult.mockResolvedValue({ id: 'r-1' });
    h.ensureUserInDb.mockResolvedValue(undefined);
  });

  it('returns 401 before AI-config when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(401);
    expect(h.ifAiUnconfigured).not.toHaveBeenCalled();
  });

  it('returns 503 before rate-limit when AI is unconfigured', async () => {
    h.ifAiUnconfigured.mockReturnValue(new Response(JSON.stringify({ error: 'unconfigured' }), { status: 503 }));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(503);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
  });

  it('returns 429 before parse when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(429);
    expect(h.resolveActOnBehalf).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without calling the model', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
  });

  it('returns 400 when role is shorter than 2 characters', async () => {
    const res = await POST(postRequest({ role: 'x', keySkills: 'Windows' }) as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Role is required/);
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns act-on-behalf status before the model when the actor cannot run for that member', async () => {
    h.resolveActOnBehalf.mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
    const res = await POST(postRequest({ ...validBody, subjectMemberId: SUBJECT_ID }) as never);
    expect(res.status).toBe(403);
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('currently still spends the model when role and skills are omitted (pinned)', async () => {
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(200);
    expect(h.prefillLinkedInHeadline).not.toHaveBeenCalled();
    const [, userMsg] = h.chatCompletion.mock.calls[0][0];
    expect(userMsg.content).toContain('Role: Not specified');
  });

  it('returns at most five headlines and saves for the subject', async () => {
    h.resolveActOnBehalf.mockResolvedValue({
      ok: true,
      subjectUserId: SUBJECT_ID,
      isOnBehalf: true,
      actorUserId: USER_ID,
      actorName: 'Pat Rivera',
    });
    h.chatCompletion.mockResolvedValue(JSON.stringify([...HEADLINES, 'Four', 'Five', 'Six']));
    const res = await POST(postRequest({ ...validBody, subjectMemberId: SUBJECT_ID }) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).headlines).toEqual([...HEADLINES, 'Four', 'Five']);
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      SUBJECT_ID,
      'linkedin_headline',
      expect.stringContaining('Help desk specialist'),
      JSON.stringify([...HEADLINES, 'Four', 'Five']),
      expect.objectContaining({ actorUserId: USER_ID }),
    );
  });

  it('still 200s when save throws', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).headlines).toEqual(HEADLINES);
  });

  it('returns 500 when the model JSON is not an array', async () => {
    h.chatCompletion.mockResolvedValue('{"headline":"nope"}');
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Invalid response format' });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('returns 500 when the model throws', async () => {
    h.chatCompletion.mockRejectedValue(new Error('provider down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'We could not generate headlines just now. Please try again in a moment.',
    });
  });
});
