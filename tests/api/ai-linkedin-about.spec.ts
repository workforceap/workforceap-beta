// @vitest-environment node
/**
 * POST /api/ai/linkedin-about spends an LLM call with the subject's resume
 * text and persists the About section. Unsigned is 401. Unconfigured AI is
 * 503 before rate-limit. Over-quota is 429 before parse. Short bullets 400.
 * Omitted role currently still spends the model (pinned). Persist failures
 * still 200.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ifAiUnconfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  saveAIToolResult: vi.fn(),
  resolveActOnBehalf: vi.fn(),
  prefillLinkedInAbout: vi.fn(),
  getMemberResumePlainText: vi.fn(),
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
  prefillLinkedInAbout: h.prefillLinkedInAbout,
}));

vi.mock('@/lib/member/getMemberResumePlainText', () => ({
  getMemberResumePlainText: h.getMemberResumePlainText,
}));

vi.mock('@/lib/ai/aiCoachContext', () => ({
  getAICoachContext: h.getAICoachContext,
  renderCoachContextForPrompt: h.renderCoachContextForPrompt,
}));

const { POST } = await import('@/app/api/ai/linkedin-about/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SUBJECT_ID = '550e8400-e29b-41d4-a716-446655440002';
const PARENT_ID = '550e8400-e29b-41d4-a716-446655440003';
const ABOUT = 'I keep clinic help desks running. I resolve Windows and Active Directory tickets. I want a team that values calm, clear support.';
const RESUME =
  'Pat Rivera\nHelp desk specialist with five years supporting Windows, Active Directory, and ticket queues in healthcare IT.';
const validBody = {
  role: 'Help desk specialist',
  bullets: 'Windows, Active Directory, and ticket-queue support in healthcare IT clinics.',
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/linkedin-about', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/ai/linkedin-about', () => {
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
    h.prefillLinkedInAbout.mockResolvedValue({ targetRole: '', resume: '' });
    h.getMemberResumePlainText.mockResolvedValue(RESUME);
    h.getAICoachContext.mockResolvedValue({ member: { fullName: 'Pat Rivera' } });
    h.renderCoachContextForPrompt.mockReturnValue('COACH: practiced interviews last week');
    h.chatCompletion.mockResolvedValue(ABOUT);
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
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without calling the model', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
  });

  it('returns 400 when bullets are shorter than 20 characters', async () => {
    const res = await POST(postRequest({ role: 'Help desk specialist', bullets: 'too short' }) as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Add a few points/);
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns act-on-behalf status before the model when the actor cannot run for that member', async () => {
    h.resolveActOnBehalf.mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
    const res = await POST(postRequest({ ...validBody, subjectMemberId: SUBJECT_ID }) as never);
    expect(res.status).toBe(403);
    expect(h.getMemberResumePlainText).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('currently still spends the model when role and bullets are omitted (pinned)', async () => {
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(200);
    expect(h.prefillLinkedInAbout).not.toHaveBeenCalled();
    expect(h.chatCompletion).toHaveBeenCalled();
    const [, userMsg] = h.chatCompletion.mock.calls[0][0];
    expect(userMsg.content).toContain('Target role: Not specified');
  });

  it('reads the subject resume, threads parentToolResultId, and saves linkedin_about', async () => {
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
    expect((await res.json()).output).toContain('help desks');
    expect(h.getMemberResumePlainText).toHaveBeenCalledWith(SUBJECT_ID, 4500);
    const [, userMsg] = h.chatCompletion.mock.calls[0][0];
    expect(userMsg.content).toContain(RESUME);
    expect(h.chatCompletion.mock.calls[0][0][0].content).toContain('regenerate with a different angle');
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      SUBJECT_ID,
      'linkedin_about',
      expect.stringContaining('Help desk specialist'),
      ABOUT,
      expect.objectContaining({ actorUserId: USER_ID, parentToolResultId: PARENT_ID }),
    );
  });

  it('still 200s when save throws', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).output).toContain('help desks');
  });

  it('returns 500 when the model returns empty output', async () => {
    h.chatCompletion.mockResolvedValue('');
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });
});
