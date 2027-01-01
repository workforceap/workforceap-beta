// @vitest-environment node
/**
 * POST /api/ai/extract-resume-skills reads only the caller's resume (no
 * act-on-behalf / body subject). Unsigned is 401. Unconfigured AI is 503
 * before rate-limit. Over-quota is 429 before the profile read. Missing
 * resume 400. Invalid model JSON 422 without save. A resume revision
 * change is 409. Persist failures still 200.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  denyMemberAi: vi.fn(),
  ifAiUnconfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  saveAIToolResult: vi.fn(),
  getMemberResumePlainText: vi.fn(),
  ensureUserInDb: vi.fn(),
  findProfile: vi.fn(),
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

// Who may use the tool is covered in tests/lib/member-ai-self-serve.spec.ts.
vi.mock('@/lib/auth/requireMemberAiAccess', () => ({
  denyUnlessMemberAiSelfServe: h.denyMemberAi,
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

vi.mock('@/lib/member/getMemberResumePlainText', () => ({
  getMemberResumePlainText: h.getMemberResumePlainText,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: { profile: { findUnique: typeof h.findProfile } }) => unknown) =>
      fn({ profile: { findUnique: h.findProfile } })),
  },
}));

const { POST } = await import('@/app/api/ai/extract-resume-skills/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-446655440099';
const RESUME =
  'Pat Rivera\nHelp desk specialist with five years supporting Windows, Active Directory, and ticket queues in healthcare IT clinics.';
const PROFILE = { resumeOriginalPath: 'u/orig.pdf', resumeEnhancedPath: 'u/enh.pdf' };
const AXES = ['Analytics', 'Engineering', 'Design', 'Strategy', 'Service', 'Research'] as const;
const MODEL_JSON = {
  axes: AXES.map((axis) => ({ axis, score: 70, evidence: ['keyword'] })),
  topSkills: ['Windows', 'Active Directory'],
  suggestedOccupations: ['Help Desk Specialist'],
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/extract-resume-skills', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/ai/extract-resume-skills', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.denyMemberAi.mockResolvedValue(null);
    h.ifAiUnconfigured.mockReturnValue(null);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.findProfile.mockResolvedValue(PROFILE);
    h.getMemberResumePlainText.mockResolvedValue(RESUME);
    h.chatCompletion.mockResolvedValue(JSON.stringify(MODEL_JSON));
    h.saveAIToolResult.mockResolvedValue({ id: 'r-1' });
    h.ensureUserInDb.mockResolvedValue(undefined);
  });

  it('returns 401 before AI-config when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(401);
    expect(h.ifAiUnconfigured).not.toHaveBeenCalled();
    expect(h.findProfile).not.toHaveBeenCalled();
  });

  it('stops at a member-access refusal before quota or spend', async () => {
    h.denyMemberAi.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
    );
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(403);
    expect(h.denyMemberAi).toHaveBeenCalledWith(USER_ID);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.findProfile).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('returns 503 before rate-limit when AI is unconfigured', async () => {
    h.ifAiUnconfigured.mockReturnValue(new Response(JSON.stringify({ error: 'unconfigured' }), { status: 503 }));
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(503);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
  });

  it('returns 429 before the profile read when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(429);
    expect(h.findProfile).not.toHaveBeenCalled();
    expect(h.getMemberResumePlainText).not.toHaveBeenCalled();
  });

  it('returns 400 when the caller has no resume, using caller userId only', async () => {
    h.getMemberResumePlainText.mockResolvedValue('too short');
    const res = await POST(postRequest({ subjectMemberId: FOREIGN_ID }) as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/No resume found/);
    expect(h.findProfile).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      select: { resumeOriginalPath: true, resumeEnhancedPath: true },
    });
    expect(h.getMemberResumePlainText).toHaveBeenCalledWith(USER_ID, 6000);
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 422 without save when the model JSON is missing an axis', async () => {
    h.chatCompletion.mockResolvedValue(
      JSON.stringify({
        axes: MODEL_JSON.axes.slice(0, 5),
        topSkills: MODEL_JSON.topSkills,
        suggestedOccupations: MODEL_JSON.suggestedOccupations,
      }),
    );
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: 'Skill extraction returned an invalid structure. Nothing was saved.',
    });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('returns 409 without save when the resume revision changes before persist', async () => {
    h.findProfile
      .mockResolvedValueOnce(PROFILE)
      .mockResolvedValueOnce({ resumeOriginalPath: 'u/new.pdf', resumeEnhancedPath: 'u/enh.pdf' });
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'Your resume changed during skill extraction. Reload and try again.',
    });
    expect(h.saveAIToolResult).not.toHaveBeenCalled();
  });

  it('currently 409s after save when the resume revision changes after persist (pinned)', async () => {
    h.findProfile
      .mockResolvedValueOnce(PROFILE)
      .mockResolvedValueOnce(PROFILE)
      .mockResolvedValueOnce({ resumeOriginalPath: 'u/new.pdf', resumeEnhancedPath: 'u/enh.pdf' });
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(409);
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      USER_ID,
      'skill_assessment',
      'AI resume skill extraction',
      expect.stringContaining('ai_resume_extraction'),
    );
  });

  it('saves caller-only skill_assessment and ignores a body subjectMemberId', async () => {
    const res = await POST(postRequest({ subjectMemberId: FOREIGN_ID }) as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toBe('ai');
    expect(body.axes).toHaveLength(6);
    expect(body.topSkills).toEqual(['Windows', 'Active Directory']);
    expect(h.getMemberResumePlainText).toHaveBeenCalledWith(USER_ID, 6000);
    expect(h.saveAIToolResult).toHaveBeenCalledWith(
      USER_ID,
      'skill_assessment',
      'AI resume skill extraction',
      expect.stringContaining('"source":"ai_resume_extraction"'),
    );
  });

  it('still 200s when save throws', async () => {
    h.saveAIToolResult.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(200);
    expect((await res.json()).source).toBe('ai');
  });

  it('returns 500 when the model throws', async () => {
    h.chatCompletion.mockRejectedValue(new Error('provider down'));
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Skill extraction failed' });
  });
});
