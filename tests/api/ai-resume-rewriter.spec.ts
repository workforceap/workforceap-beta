// @vitest-environment node
/**
 * POST /api/ai/resume-rewriter spends an LLM call and persists a rewrite
 * for the act-on-behalf subject. Unsigned is 401. Unconfigured AI is 503
 * before rate-limit. Over-quota is 429 before parse. Schema refusal is
 * before prefill. Act-on-behalf refusal is before the model. Persist
 * failures still 200.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ifAiUnconfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  saveAIToolResult: vi.fn(),
  resolveActOnBehalf: vi.fn(),
  prefillResumeRewriter: vi.fn(),
  loadCoachContextBlock: vi.fn(),
  ensureUserInDb: vi.fn(),
  findProfile: vi.fn(),
  analyzeResume: vi.fn(),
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
  prefillResumeRewriter: h.prefillResumeRewriter,
}));

vi.mock('@/lib/ai/coachContextBlock', () => ({
  loadCoachContextBlock: h.loadCoachContextBlock,
}));

vi.mock('@/lib/ai/resumeScore', () => ({
  analyzeResume: h.analyzeResume,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: { profile: { findUnique: typeof h.findProfile } }) => unknown) =>
      fn({ profile: { findUnique: h.findProfile } })),
  },
}));

const { POST } = await import('@/app/api/ai/resume-rewriter/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SUBJECT_ID = '550e8400-e29b-41d4-a716-446655440002';
const SESSION_ID = '550e8400-e29b-41d4-a716-446655440003';
const RESUME =
  'Pat Rivera\nHelp desk specialist with five years supporting Windows, Active Directory, and ticket queues in healthcare IT clinics. Trained three new employees.';
const OUTPUT = `## REPOSITIONED RESUME
Help desk specialist — clinic IT support.
## HOW WE POSITIONED YOU
• Moved the training bullet forward.`;
const validBody = {
  resume: RESUME,
  jobTarget: 'Help desk specialist',
  targetSalary: '$62,000',
  targetLocation: 'Austin, TX',
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/resume-rewriter', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/ai/resume-rewriter', () => {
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
    h.prefillResumeRewriter.mockResolvedValue({ ok: true, resume: RESUME, jobTarget: 'Help desk specialist', framework: 'auto' });
    h.loadCoachContextBlock.mockResolvedValue('\n\nCOACH: practiced interviews last week');
    h.findProfile.mockResolvedValue({ employmentStatus: 'employed', educationLevel: 'bachelor' });
    h.analyzeResume.mockResolvedValue({
      structural: {
        composite: 50,
        breakdown: {
          structure: { score: 50, notes: ['  • L4 vague printer bullet'] },
        },
      },
      occupations: [{ title: 'Help Desk Specialist' }],
      onetCoverage: [{ title: 'Help Desk Specialist', topGaps: [{ skill: { name: 'Ticketing', importance: 80 } }] }],
      marketCoverage: [{ mustHaveMissing: [{ phrase: 'ITIL', frequency: 0.8 }] }],
    });
    h.chatCompletion.mockResolvedValue(OUTPUT);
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
      new Response(JSON.stringify({ error: 'unconfigured', code: 'ai_unconfigured' }), { status: 503 }),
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
    expect(h.resolveActOnBehalf).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without calling the model', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 before prefill when resume is under 50 characters (schema currently requires it)', async () => {
    const res = await POST(postRequest({ resume: 'too short', jobTarget: 'Help desk specialist' }) as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Resume must be at least 50 characters/);
    expect(h.prefillResumeRewriter).not.toHaveBeenCalled();
    expect(h.resolveActOnBehalf).not.toHaveBeenCalled();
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

  it('interpolates goal, evidence, and experienced framework and saves for the subject', async () => {
    h.resolveActOnBehalf.mockResolvedValue({
      ok: true,
      subjectUserId: SUBJECT_ID,
      isOnBehalf: true,
      actorUserId: USER_ID,
      actorName: 'Pat Rivera',
    });
    const res = await POST(
      postRequest({ ...validBody, subjectMemberId: SUBJECT_ID, sessionId: SESSION_ID }) as never,
    );
    expect(res.status).toBe(200);
    const rewritten = (await res.json()).output as string;
    expect(rewritten).toContain('REPOSITIONED RESUME');
    expect(rewritten).not.toContain('## REPOSITIONED RESUME');
    expect(h.findProfile).toHaveBeenCalledWith({
      where: { userId: SUBJECT_ID },
      select: { employmentStatus: true, educationLevel: true },
    });
    const [systemMsg, userMsg] = h.chatCompletion.mock.calls[0][0];
    expect(systemMsg.content).toContain('FRAMEWORK: Experienced professional');
    expect(systemMsg.content).toContain('COACH: practiced interviews last week');
    expect(userMsg.content).toContain('Target role: Help desk specialist');
    expect(userMsg.content).toContain('Target salary range: $62,000');
    expect(userMsg.content).toContain('Target location/market: Austin, TX');
    expect(userMsg.content).toContain('Ticketing');
    expect(userMsg.content).toContain('ITIL');
    expect(userMsg.content).toContain(RESUME);
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      SUBJECT_ID,
      'resume_rewriter',
      'Help desk specialist | Austin, TX | $62,000',
      expect.stringContaining('REPOSITIONED RESUME'),
      expect.objectContaining({ actorUserId: USER_ID, actorName: 'Pat Rivera', sessionId: SESSION_ID }),
    );
  });

  it('skips the profile read when a concrete framework is sent', async () => {
    const res = await POST(postRequest({ ...validBody, resumeFramework: 'early_career' }) as never);
    expect(res.status).toBe(200);
    expect(h.findProfile).not.toHaveBeenCalled();
    const [systemMsg] = h.chatCompletion.mock.calls[0][0];
    expect(systemMsg.content).toContain('FRAMEWORK: Early-career / limited work history');
  });

  it('still 200s when save throws', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).output).toContain('clinic IT support');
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
      error: 'We could not rewrite your resume just now. Please try again in a moment.',
    });
  });
});
