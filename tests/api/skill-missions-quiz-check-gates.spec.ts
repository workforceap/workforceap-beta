// @vitest-environment node
/**
 * POST /api/skill-missions/[courseSlug]/quiz-check leftover gates. Unsigned
 * is 401 before SQL. Invalid JSON is 400 without a lookup. Missing
 * missionKey currently uses the first Zod message (pinned). A graded
 * answer currently returns correctIndex and explanation (pinned). Throw
 * currently `{ ok: false, code: 'server_error' }` without echoing
 * upstream text. Unlock/transfer stays in
 * skill-missions-evaluate-hardening.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findUnique: vi.fn(),
  currentOrganizationEnrollments: vi.fn(),
  resolveProgressBackedProgramSlug: vi.fn(),
  parseSkillMissionEventKey: vi.fn(),
  resolveSkillMissionAssignment: vi.fn(),
  isCurriculumVersionMismatch: vi.fn(),
  resolveSkillMissionForCurriculum: vi.fn(),
  buildSkillMissionEventKey: vi.fn(),
  isSkillMissionCourseUnlocked: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({ getUser: h.getUser }));

vi.mock('@/lib/member/currentOrganizationEnrollments', () => ({
  currentOrganizationEnrollments: h.currentOrganizationEnrollments,
  resolveProgressBackedProgramSlug: h.resolveProgressBackedProgramSlug,
  PROGRESS_BACKED_COURSE_PROGRESS_QUERY: { take: 5 },
  PROGRESS_BACKED_COURSERA_PROGRESS_QUERY: { take: 5 },
}));

vi.mock('@/lib/member/skillMissionCurriculum', () => ({
  parseSkillMissionEventKey: h.parseSkillMissionEventKey,
  resolveSkillMissionAssignment: h.resolveSkillMissionAssignment,
  isCurriculumVersionMismatch: h.isCurriculumVersionMismatch,
  resolveSkillMissionForCurriculum: h.resolveSkillMissionForCurriculum,
  buildSkillMissionEventKey: h.buildSkillMissionEventKey,
}));

vi.mock('@/lib/member/skillMissionCompletion', () => ({
  isSkillMissionCourseUnlocked: h.isSkillMissionCourseUnlocked,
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

const { POST } = await import('@/app/api/skill-missions/[courseSlug]/quiz-check/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const COURSE = 'foundations-data';
const MISSION_KEY = 'google-data-analytics::v1::foundations-data';

function ctx(courseSlug = COURSE) {
  return { params: Promise.resolve({ courseSlug }) };
}

function post(body: unknown, courseSlug = COURSE) {
  return POST(
    new Request(`http://localhost/api/skill-missions/${courseSlug}/quiz-check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    ctx(courseSlug),
  );
}

describe('POST /api/skill-missions/[courseSlug]/quiz-check leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'm@example.com' });
    h.findUnique.mockResolvedValue({
      organizationId: 'org-a',
      enrolledProgram: 'google-data-analytics',
      courseEnrollments: [],
      courseProgress: [],
      courseraCourseProgress: [],
    });
    h.currentOrganizationEnrollments.mockReturnValue({
      enrolledProgram: 'google-data-analytics',
      enrollments: [],
    });
    h.resolveProgressBackedProgramSlug.mockReturnValue(null);
    h.parseSkillMissionEventKey.mockReturnValue({
      programSlug: 'google-data-analytics',
      curriculumVersion: 'v1',
      missionCourseSlug: COURSE,
    });
    h.resolveSkillMissionAssignment.mockReturnValue({
      programSlug: 'google-data-analytics',
      curriculumVersion: 'v1',
    });
    h.isCurriculumVersionMismatch.mockReturnValue(false);
    h.resolveSkillMissionForCurriculum.mockReturnValue({
      definition: {
        courseSlug: COURSE,
        quizQuestions: [
          { correctIndex: 2, explanation: 'Count the duplicates first.' },
        ],
      },
    });
    h.buildSkillMissionEventKey.mockReturnValue(MISSION_KEY);
    h.isSkillMissionCourseUnlocked.mockResolvedValue(true);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ missionKey: MISSION_KEY, questionIndex: 0, selectedIndex: 2 });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      ok: false,
      error: 'Unauthorized',
      code: 'unauthorized',
    });
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('returns 400 without a lookup when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      ok: false,
      error: 'Invalid JSON',
      code: 'invalid_request',
    });
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('currently uses the first Zod message when missionKey is missing', async () => {
    const res = await post({ questionIndex: 0, selectedIndex: 0 });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      ok: false,
      error: 'Required',
      code: 'invalid_request',
    });
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('currently returns correctIndex and explanation after unlock', async () => {
    const res = await post({ missionKey: MISSION_KEY, questionIndex: 0, selectedIndex: 2 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      correct: true,
      correctIndex: 2,
      explanation: 'Count the duplicates first.',
    });
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: expect.any(Object),
    });
    expect(h.isSkillMissionCourseUnlocked).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        userEmail: 'm@example.com',
      }),
    );
  });

  it('returns 500 without upstream text when unlock throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.isSkillMissionCourseUnlocked.mockRejectedValue(new Error('db.internal:5432'));
    const res = await post({ missionKey: MISSION_KEY, questionIndex: 0, selectedIndex: 0 });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      ok: false,
      error: 'Something went wrong on our side. Your answer was not checked. Please try again.',
      code: 'server_error',
    });
    expect(text).not.toContain('db.internal');
    spy.mockRestore();
  });
});
