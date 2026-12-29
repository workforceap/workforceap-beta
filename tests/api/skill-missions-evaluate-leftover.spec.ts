// @vitest-environment node
/**
 * POST /api/skill-missions/[courseSlug]/evaluate leftover live identity.
 * Unsigned is 401 before rate-limit. Currently still 429 before parse
 * (pinned leftover). Live unlock currently still uses the caller's session
 * email and caller id (pinned). Throw currently 500
 * `{ ok: false, code: 'server_error' }` without echo. Input/scope stays in
 * skill-missions-evaluate-hardening.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  findUnique: vi.fn(),
  isSkillMissionCourseUnlocked: vi.fn(),
  evaluateSkillMission: vi.fn(),
  saveMissionArtifact: vi.fn(),
  reserveMissionAttempt: vi.fn(),
  commitMissionVerdict: vi.fn(),
  releaseMissionAttempt: vi.fn(),
}));

vi.mock('next/server', () => ({
  NextRequest: Request,
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
      }),
  },
}));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/auth/server', () => ({ getUser: h.getUser }));
vi.mock('@/lib/rate-limit', () => ({ checkAIToolRateLimit: h.checkAIToolRateLimit }));
vi.mock('@/lib/member/skillMissionCompletion', () => ({
  isSkillMissionCourseUnlocked: h.isSkillMissionCourseUnlocked,
}));
vi.mock('@/lib/ai/skillMissionEval', () => ({
  MissionEvalUnavailableError: class MissionEvalUnavailableError extends Error {},
  evaluateSkillMission: h.evaluateSkillMission,
  saveMissionArtifact: h.saveMissionArtifact,
}));
vi.mock('@/lib/member/skillMissions', () => ({
  reserveMissionAttempt: h.reserveMissionAttempt,
  commitMissionVerdict: h.commitMissionVerdict,
  releaseMissionAttempt: h.releaseMissionAttempt,
}));
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    user: { findUnique: h.findUnique },
  },
}));

const { POST } = await import('@/app/api/skill-missions/[courseSlug]/evaluate/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const PROGRAM = 'data-analytics-professional-certificate-google';
const VERSION = '2026-approved-v2';
const COURSE = 'data-analytics-course-1';
const MISSION_KEY = `${PROGRAM}:curriculum:${VERSION}:mission:${COURSE}`;
const GOOD_RESPONSE = 'I cleaned the sales export, joined it to the regions table, and shared a short summary.';

function evaluateRequest(overrides: Record<string, unknown> = {}) {
  return new Request(`http://localhost/api/skill-missions/${COURSE}/evaluate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      missionKey: MISSION_KEY,
      quizAnswers: [
        { questionIndex: 0, selectedIndex: 0 },
        { questionIndex: 1, selectedIndex: 0 },
        { questionIndex: 2, selectedIndex: 0 },
      ],
      scenarioResponse: GOOD_RESPONSE,
      ...overrides,
    }),
  });
}

const params = { params: Promise.resolve({ courseSlug: COURSE }) };
const evaluate = (request: Request) => POST(request as never, params);

describe('POST /api/skill-missions/[courseSlug]/evaluate leftover live identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'member@example.test' });
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.findUnique.mockResolvedValue({
      organizationId: 'org-a',
      enrolledProgram: PROGRAM,
      courseEnrollments: [
        { organizationId: 'org-a', programSlug: PROGRAM, curriculumVersion: VERSION, isPrimary: true },
      ],
      courseProgress: [],
      courseraCourseProgress: [],
    });
    h.isSkillMissionCourseUnlocked.mockResolvedValue(true);
    h.reserveMissionAttempt.mockResolvedValue({ submissionId: 'sub-1' });
    h.evaluateSkillMission.mockResolvedValue({
      verdict: 'passed',
      coachingNote: 'Clear evidence.',
      starStory: 'A concise STAR story.',
      resumeBullet: 'Delivered a measurable result.',
      skillsUnlocked: ['Analysis'],
    });
    h.saveMissionArtifact.mockResolvedValue('artifact-1');
    h.commitMissionVerdict.mockResolvedValue({ kind: 'recorded', aiToolResultId: 'ai-1' });
  });

  it('returns 401 before rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await evaluate(evaluateRequest());
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ ok: false, code: 'unauthorized' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.isSkillMissionCourseUnlocked).not.toHaveBeenCalled();
  });

  it('currently still 429s before parse', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await evaluate(evaluateRequest());
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ ok: false, code: 'rate_limited' });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledExactlyOnceWith(USER_ID);
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.isSkillMissionCourseUnlocked).not.toHaveBeenCalled();
  });

  it('currently still unlocks live Coursera with the caller id and session email', async () => {
    const res = await evaluate(evaluateRequest());
    expect(res.status).toBe(200);
    expect(h.isSkillMissionCourseUnlocked).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userId: USER_ID,
        organizationId: 'org-a',
        userEmail: 'member@example.test',
        allowB4BFallback: true,
        b4bTimeoutMs: 1200,
      }),
    );
  });

  it('returns 500 without upstream text when the lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findUnique.mockRejectedValue(new Error('db.internal:5432'));
    const res = await evaluate(evaluateRequest());
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({
      ok: false,
      code: 'server_error',
      error: 'Something went wrong on our side. Your response was not graded. Please try again.',
    });
    expect(text).not.toContain('db.internal');
    expect(h.isSkillMissionCourseUnlocked).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
