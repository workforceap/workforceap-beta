// @vitest-environment node
/**
 * POST /api/skill-missions/[courseSlug]/hint leftover gates. Unsigned is
 * 401 before rate-limit. 429 currently fires before parse (pinned).
 * Invalid JSON is 400 without an org lookup. Missing missionKey currently
 * uses the first Zod message (pinned). Unconfigured throw currently
 * `{ ok: false, error: 'Could not load a coaching hint right now.',
 * code: 'server_error' }` (pinned). Sanitization stays in
 * skill-mission-hint.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  getSubjectOrganizationId: vi.fn(),
  findUnique: vi.fn(),
  memberEventCount: vi.fn(),
  persistEvent: vi.fn(),
  isSkillMissionCourseUnlocked: vi.fn(),
  resolveSkillMissionAssignment: vi.fn(),
  isCurriculumVersionMismatch: vi.fn(),
  resolveSkillMissionForCurriculum: vi.fn(),
  buildSkillMissionEventKey: vi.fn(),
  parseSkillMissionEventKey: vi.fn(),
  generateSkillMissionHint: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({ getUser: h.getUser }));
vi.mock('@/lib/rate-limit', () => ({ checkAIToolRateLimit: h.checkAIToolRateLimit }));
vi.mock('@/lib/tenant/organization', () => ({
  getSubjectOrganizationId: h.getSubjectOrganizationId,
}));
vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: async (_orgId: string, fn: (db: { user: { findUnique: typeof h.findUnique } }) => unknown) =>
    fn({ user: { findUnique: h.findUnique } }),
}));
vi.mock('@/lib/events/track', () => ({ persistEvent: h.persistEvent }));
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: { findUnique: h.findUnique },
    memberEvent: { count: h.memberEventCount },
  },
}));
vi.mock('@/lib/member/skillMissionCompletion', () => ({
  isSkillMissionCourseUnlocked: h.isSkillMissionCourseUnlocked,
}));
vi.mock('@/lib/member/skillMissionCurriculum', () => ({
  resolveSkillMissionAssignment: h.resolveSkillMissionAssignment,
  isCurriculumVersionMismatch: h.isCurriculumVersionMismatch,
  resolveSkillMissionForCurriculum: h.resolveSkillMissionForCurriculum,
  buildSkillMissionEventKey: h.buildSkillMissionEventKey,
  parseSkillMissionEventKey: h.parseSkillMissionEventKey,
}));
vi.mock('@/lib/ai/skillMissionHint', () => ({
  generateSkillMissionHint: h.generateSkillMissionHint,
}));

const { POST } = await import('@/app/api/skill-missions/[courseSlug]/hint/route');

const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MISSION_KEY = 'google-data-analytics::v1::foundations-data';

function ctx(courseSlug = 'foundations-data') {
  return { params: Promise.resolve({ courseSlug }) };
}

function post(body: unknown, courseSlug = 'foundations-data') {
  return POST(
    new Request(`http://localhost/api/skill-missions/${courseSlug}/hint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    ctx(courseSlug),
  );
}

describe('POST /api/skill-missions/[courseSlug]/hint leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: MEMBER_ID, email: 'm@example.com' });
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.getSubjectOrganizationId.mockResolvedValue(ORG_ID);
    h.findUnique.mockResolvedValue({
      organizationId: ORG_ID,
      enrolledProgram: 'google-data-analytics',
      courseEnrollments: [],
    });
    h.parseSkillMissionEventKey.mockReturnValue({
      programSlug: 'google-data-analytics',
      curriculumVersion: 'v1',
      missionCourseSlug: 'foundations-data',
    });
    h.resolveSkillMissionAssignment.mockReturnValue({
      programSlug: 'google-data-analytics',
      curriculumVersion: 'v1',
    });
    h.isCurriculumVersionMismatch.mockReturnValue(false);
    h.resolveSkillMissionForCurriculum.mockReturnValue({
      definition: {
        courseSlug: 'foundations-data',
        courseTitle: 'Foundations: Data, Data, Everywhere',
        skillLabels: ['Data Cleaning'],
        scenarioPrompt: 'Describe a messy dataset you cleaned.',
        evidenceHint: 'Name the issue and verification step.',
      },
    });
    h.buildSkillMissionEventKey.mockReturnValue(MISSION_KEY);
    h.isSkillMissionCourseUnlocked.mockResolvedValue(true);
    h.memberEventCount.mockResolvedValue(0);
    h.persistEvent.mockResolvedValue(undefined);
    h.generateSkillMissionHint.mockResolvedValue({
      hint: 'Show how you checked for duplicates before summarizing.',
      focusSkills: ['Data Cleaning'],
      checklist: ['Name the data issue.', 'Show how you validated the fix.'],
      generatedBy: 'ai',
    });
  });

  it('returns 401 before rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ missionKey: MISSION_KEY });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: 'Unauthorized', code: 'unauthorized' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.getSubjectOrganizationId).not.toHaveBeenCalled();
    expect(h.generateSkillMissionHint).not.toHaveBeenCalled();
  });

  it('currently rate-limits before parse', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await post('not-json');
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      ok: false,
      error: 'Rate limit exceeded. Please try again in a few minutes.',
      code: 'rate_limited',
    });
    expect(h.getSubjectOrganizationId).not.toHaveBeenCalled();
    expect(h.generateSkillMissionHint).not.toHaveBeenCalled();
  });

  it('returns 400 without an org lookup when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: 'Invalid JSON', code: 'invalid_request' });
    expect(h.getSubjectOrganizationId).not.toHaveBeenCalled();
    expect(h.generateSkillMissionHint).not.toHaveBeenCalled();
  });

  it('currently uses the first Zod message when missionKey is missing', async () => {
    const res = await post({});
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.code).toBe('invalid_request');
    expect(body.error).toBe('Required');
    expect(h.generateSkillMissionHint).not.toHaveBeenCalled();
  });

  it('returns 403 without an LLM call when the caller has no org', async () => {
    h.getSubjectOrganizationId.mockRejectedValue(new Error('no org'));
    const res = await post({ missionKey: MISSION_KEY, scenarioDraft: 'My draft' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      ok: false,
      error: 'You must be enrolled in a program to request a coaching hint.',
      code: 'not_enrolled',
    });
    expect(h.generateSkillMissionHint).not.toHaveBeenCalled();
  });

  it('currently returns a stable 500 envelope when hint generation throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.generateSkillMissionHint.mockRejectedValue(new Error('provider down'));
    const res = await post({ missionKey: MISSION_KEY, scenarioDraft: 'My draft' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      ok: false,
      error: 'Could not load a coaching hint right now.',
      code: 'server_error',
    });
    spy.mockRestore();
  });
});
