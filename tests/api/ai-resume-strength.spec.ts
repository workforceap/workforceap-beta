// @vitest-environment node
/**
 * POST /api/ai/resume-strength spends an analysis pipeline (and a legacy
 * LLM fallback) and persists the narrative for the act-on-behalf subject.
 * Unsigned is 401. Unconfigured AI is 503 before rate-limit. Over-quota is
 * 429 before parse. Act-on-behalf refusal is before analysis. Persist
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
  loadCoachContextBlock: vi.fn(),
  ensureUserInDb: vi.fn(),
  analyzeResume: vi.fn(),
  scoreStructural: vi.fn(),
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

vi.mock('@/lib/ai/coachContextBlock', () => ({
  loadCoachContextBlock: h.loadCoachContextBlock,
}));

vi.mock('@/lib/ai/resumeScore', () => ({
  analyzeResume: h.analyzeResume,
  scoreStructural: h.scoreStructural,
}));

const { POST } = await import('@/app/api/ai/resume-strength/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SUBJECT_ID = '550e8400-e29b-41d4-a716-446655440002';
const SESSION_ID = '550e8400-e29b-41d4-a716-446655440003';
const RESUME =
  'Pat Rivera\nHelp desk specialist with five years supporting Windows, Active Directory, and ticket queues in healthcare IT clinics. Trained three new employees and kept clinic printers online.';
const NARRATIVE = 'OVERALL SCORE: 72%\nSTRENGTHS:\n• Windows and Active Directory support';
const ANALYSIS = {
  composite: 72,
  pillars: {
    structural: { score: 70, label: 'Structure & ATS basics' },
    onetCoverage: { score: 65, label: 'O*NET coverage' },
    marketCoverage: null,
  },
  structural: { composite: 70, breakdown: { structure: { score: 70, notes: [] } } },
  occupations: [{ title: 'Help Desk Specialist', onetCode: '15-1232.00' }],
  onetCoverage: [
    {
      onetCode: '15-1232.00',
      title: 'Help Desk Specialist',
      coverageScore: 65,
      topGaps: [{ skill: { name: 'Ticketing', importance: 80 }, bestSimilarity: 0.2 }],
    },
  ],
  marketCoverage: [],
  narrative: NARRATIVE,
  diagnostics: { structuralMs: 1, occupationsMs: 0, onetMs: 0, marketMs: 0, synthesisMs: 0 },
};
const validBody = { resume: RESUME };

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/resume-strength', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/ai/resume-strength', () => {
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
    h.loadCoachContextBlock.mockResolvedValue('\n\nCOACH: practiced interviews last week');
    h.analyzeResume.mockResolvedValue(ANALYSIS);
    h.scoreStructural.mockReturnValue({ composite: 55 });
    h.chatCompletion.mockResolvedValue('LEGACY NARRATIVE');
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
    h.ifAiUnconfigured.mockReturnValue(new Response(JSON.stringify({ error: 'unconfigured' }), { status: 503 }));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(503);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.analyzeResume).not.toHaveBeenCalled();
  });

  it('returns 429 before parse when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(429);
    expect(h.resolveActOnBehalf).not.toHaveBeenCalled();
    expect(h.analyzeResume).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without analyzing', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.analyzeResume).not.toHaveBeenCalled();
  });

  it('returns 400 when resume is shorter than 100 characters', async () => {
    const res = await POST(postRequest({ resume: 'too short' }) as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Resume must be at least 100 characters/);
    expect(h.resolveActOnBehalf).not.toHaveBeenCalled();
    expect(h.analyzeResume).not.toHaveBeenCalled();
  });

  it('returns act-on-behalf status before analysis when the actor cannot run for that member', async () => {
    h.resolveActOnBehalf.mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
    const res = await POST(postRequest({ ...validBody, subjectMemberId: SUBJECT_ID }) as never);
    expect(res.status).toBe(403);
    expect(h.loadCoachContextBlock).not.toHaveBeenCalled();
    expect(h.analyzeResume).not.toHaveBeenCalled();
  });

  it('analyzes the subject resume and saves resume_analysis', async () => {
    h.resolveActOnBehalf.mockResolvedValue({
      ok: true,
      subjectUserId: SUBJECT_ID,
      isOnBehalf: true,
      actorUserId: USER_ID,
      actorName: 'Pat Rivera',
    });
    const res = await POST(postRequest({ ...validBody, subjectMemberId: SUBJECT_ID, sessionId: SESSION_ID }) as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.output).toContain('Windows and Active Directory');
    expect(body.composite).toBe(72);
    expect(body.onetCoverage).toEqual([
      {
        onetCode: '15-1232.00',
        title: 'Help Desk Specialist',
        coverageScore: 65,
        topGaps: [{ skill: 'Ticketing', importance: 80, bestSimilarity: 0.2 }],
      },
    ]);
    expect(h.loadCoachContextBlock).toHaveBeenCalledWith(SUBJECT_ID);
    expect(h.analyzeResume).toHaveBeenCalledWith(RESUME, { coachContextBlock: '\n\nCOACH: practiced interviews last week' });
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      SUBJECT_ID,
      'resume_analysis',
      'Resume strength',
      NARRATIVE,
      expect.objectContaining({ actorUserId: USER_ID, sessionId: SESSION_ID }),
    );
  });

  it('falls back to structural + a single LLM call when analyzeResume throws', async () => {
    h.analyzeResume.mockRejectedValue(new Error('pipeline down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    const fallback = await res.json();
    expect(fallback.output).toBe('LEGACY NARRATIVE');
    expect(fallback.composite).toBe(55);
    expect(h.scoreStructural).toHaveBeenCalledWith(RESUME);
    expect(h.chatCompletion).toHaveBeenCalled();
    const [systemMsg] = h.chatCompletion.mock.calls[0][0];
    expect(systemMsg.content).toContain('COACH: practiced interviews last week');
  });

  it('still 200s when save throws', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).composite).toBe(72);
  });

  it('returns 500 when the analysis narrative is empty', async () => {
    h.analyzeResume.mockResolvedValue({ ...ANALYSIS, narrative: '' });
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'We could not generate a response. Please try again.' });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });
});
