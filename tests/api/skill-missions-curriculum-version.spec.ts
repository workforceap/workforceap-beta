import { missionCompletionEvidence } from '@/lib/member/missionCourseUnlock';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/server', () => ({
  NextRequest: Request,
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      }),
  },
}));

vi.mock('@/lib/auth/server', () => ({
  getUser: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: any) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? arg(prisma) : Promise.all(arg);
    }),
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async () => [{ now: new Date() }]),
    user: { findUnique: vi.fn() },
    courseProgress: { findFirst: vi.fn() },
    memberEvent: { count: vi.fn(), update: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })), create: vi.fn(), findFirst: vi.fn() },
  },
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: vi.fn(async () => ({ success: true })),
}));

vi.mock('@/lib/ai/skillMissionEval', () => ({
  MissionEvalUnavailableError: class MissionEvalUnavailableError extends Error {},
  evaluateSkillMission: vi.fn(),
  saveMissionArtifact: vi.fn(async () => 'ai-result-1'),
}));

import { POST as evaluateMission } from '@/app/api/skill-missions/[courseSlug]/evaluate/route';
import { POST as checkQuiz } from '@/app/api/skill-missions/[courseSlug]/quiz-check/route';
import { getUser } from '@/lib/auth/server';
import { prisma } from '@/lib/db/prisma';
import { evaluateSkillMission } from '@/lib/ai/skillMissionEval';
import {
  programSlugReadCandidates,
} from '@/lib/content/programSlug';

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const PROGRAM = 'data-analytics-professional-certificate-google';
const PROGRAM_ALIAS = 'management-and-data-analyst-professional-certificate-google-ibm';
const VERSION = '2026-approved-v2';

function missionRequest(missionKey: string): Request {
  return new Request('http://localhost/api/skill-missions/data-analytics-course-1/evaluate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      missionKey,
      quizAnswers: [
        { questionIndex: 0, selectedIndex: 0 },
        { questionIndex: 1, selectedIndex: 0 },
        { questionIndex: 2, selectedIndex: 0 },
      ],
      scenarioResponse: 'A sufficiently detailed mission response for the evaluator.',
    }),
  });
}

function assignment(curriculumVersion = VERSION, programSlug = PROGRAM) {
  return {
    enrolledProgram: programSlug,
    courseEnrollments: [{
      programSlug,
      curriculumVersion,
      isPrimary: true,
    }],
  };
}

describe('Skill Mission curriculum-version mutation gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getUser).mockResolvedValue({ id: USER_ID, email: 'member@example.test' } as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValue(assignment() as any);
    vi.mocked(prisma.memberEvent.count).mockResolvedValue(0);
    vi.mocked(prisma.memberEvent.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.memberEvent.create).mockResolvedValue({ id: 'submission-1' } as any);
    vi.mocked(evaluateSkillMission).mockResolvedValue({
      verdict: 'passed',
      coachingNote: 'Clear evidence.',
      starStory: 'A concise STAR story.',
      resumeBullet: 'Delivered a measurable result.',
      skillsUnlocked: ['Analysis'],
    });
  });

  it('unlocks the IBM capstone only from completion in its assigned program and keeps the historic event identity', async () => {
    const programSlug = 'it-support-professional-certificate-ibm';
    const courseSlug = 'it-support-course-7';
    const missionKey = `${programSlug}:mission:${courseSlug}`;
    vi.mocked(prisma.user.findUnique).mockResolvedValue(assignment('legacy-v1', programSlug) as any);
    let storedProgram = programSlug;
    vi.mocked(prisma.courseProgress.findFirst).mockImplementation((async (query: any) => {
      return query.where.userId === USER_ID && query.where.programSlug.in.includes(storedProgram)
        && query.where.courseSlug?.in.includes('technical-support-case-studies') ? { id: 'capstone-completion' } : null;
    }) as any);
    const response = await evaluateMission(missionRequest(missionKey) as any, { params: Promise.resolve({ courseSlug }) });
    expect(response.status).toBe(200);
    expect(evaluateSkillMission).toHaveBeenCalledWith(expect.objectContaining({ courseSlug: 'technical-support-case-studies', missionKey }));
    for (const [query] of vi.mocked(prisma.memberEvent.create).mock.calls) {
      expect(query.data.entityId).toBe(missionKey);
      expect(query.data.metadata).toEqual(expect.objectContaining({ assignedCourseSlug: 'technical-support-case-studies', curriculumVersion: 'legacy-v1' }));
    }
    storedProgram = PROGRAM;
    vi.mocked(evaluateSkillMission).mockClear();
    const rejected = await evaluateMission(missionRequest(missionKey) as any, { params: Promise.resolve({ courseSlug }) });
    expect(rejected.status).toBe(403);
    expect(evaluateSkillMission).not.toHaveBeenCalled();
  });

  it('rejects a legacy-only mission for a v2 learner before progress or event writes', async () => {
    const courseSlug = 'data-analytics-course-8';
    const missionKey = `${PROGRAM}:curriculum:${VERSION}:mission:${courseSlug}`;

    const res = await evaluateMission(missionRequest(missionKey) as any, {
      params: Promise.resolve({ courseSlug }),
    });

    expect(res.status).toBe(404);
    expect(prisma.courseProgress.findFirst).not.toHaveBeenCalled();
    expect(prisma.memberEvent.count).not.toHaveBeenCalled();
    expect(prisma.memberEvent.create).not.toHaveBeenCalled();
    expect(evaluateSkillMission).not.toHaveBeenCalled();
  });

  it('accepts an assigned v2 mission using canonical completion and version-scoped events', async () => {
    const courseSlug = 'data-analytics-course-1';
    const missionKey = `${PROGRAM}:curriculum:${VERSION}:mission:${courseSlug}`;
    vi.mocked(prisma.courseProgress.findFirst).mockResolvedValue({ id: 'progress-1' } as any);

    const res = await evaluateMission(missionRequest(missionKey) as any, {
      params: Promise.resolve({ courseSlug }),
    });

    expect(res.status).toBe(200);
    expect(prisma.courseProgress.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: USER_ID,
          programSlug: { in: programSlugReadCandidates(PROGRAM) },
          courseSlug: { in: expect.arrayContaining(['foundations-data']) },
          status: 'COMPLETED',
        }),
      }),
    );
    expect(evaluateSkillMission).toHaveBeenCalledWith(
      expect.objectContaining({
        courseSlug: 'foundations-data',
        programSlug: PROGRAM,
        missionKey,
      }),
    );
    expect(prisma.memberEvent.create).toHaveBeenCalledTimes(2);
    for (const [call] of vi.mocked(prisma.memberEvent.create).mock.calls) {
      expect(call.data).toEqual(expect.objectContaining({ entityId: missionKey }));
      expect(call.data.metadata).toEqual(expect.objectContaining({
        curriculumVersion: VERSION,
        assignedCourseSlug: 'foundations-data',
      }));
    }
  });

  it('rejects an unknown pinned version before mission writes', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue(assignment('future-unapproved-v3') as any);
    const courseSlug = 'data-analytics-course-1';

    const res = await evaluateMission(missionRequest(
      `${PROGRAM}:curriculum:future-unapproved-v3:mission:${courseSlug}`,
    ) as any, { params: Promise.resolve({ courseSlug }) });

    expect(res.status).toBe(404);
    expect(prisma.courseProgress.findFirst).not.toHaveBeenCalled();
    expect(prisma.memberEvent.create).not.toHaveBeenCalled();
  });

  it('accepts alias-backed progress for both mission mutation reads', async () => {
    const courseSlug = 'data-analytics-course-1';
    const missionKey = `${PROGRAM}:curriculum:${VERSION}:mission:${courseSlug}`;
    vi.mocked(prisma.courseProgress.findFirst).mockImplementation((async (query: any) => {
      const candidates = query.where.programSlug?.in ?? [];
      return candidates.includes(PROGRAM_ALIAS) ? { id: 'alias-progress-1' } : null;
    }) as any);

    const evaluateResponse = await evaluateMission(missionRequest(missionKey) as any, {
      params: Promise.resolve({ courseSlug }),
    });
    const quizResponse = await checkQuiz(new Request(
      'http://localhost/api/skill-missions/data-analytics-course-1/quiz-check',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ missionKey, questionIndex: 0, selectedIndex: 0 }),
      },
    ) as any, { params: Promise.resolve({ courseSlug }) });

    expect(evaluateResponse.status).toBe(200);
    expect(quizResponse.status).toBe(200);
    expect(prisma.courseProgress.findFirst).toHaveBeenCalledTimes(2);
    for (const [query] of vi.mocked(prisma.courseProgress.findFirst).mock.calls) {
      expect((query as any)?.where?.programSlug).toEqual({
        in: programSlugReadCandidates(PROGRAM),
      });
    }
  });

  it('matches canonical progress when the enrollment uses a retired alias', async () => {
    const courseSlug = 'data-analytics-course-1';
    const missionKey = `${PROGRAM}:curriculum:${VERSION}:mission:${courseSlug}`;
    vi.mocked(prisma.user.findUnique).mockResolvedValue(
      assignment(VERSION, PROGRAM_ALIAS) as any,
    );
    vi.mocked(prisma.courseProgress.findFirst).mockImplementation(((query: any) => {
      const storedProgramSlug = PROGRAM;
      const requestedProgram = query.where.programSlug;
      const matches = typeof requestedProgram === 'string'
        ? requestedProgram === storedProgramSlug
        : requestedProgram?.in?.includes(storedProgramSlug);
      return Promise.resolve(matches ? { id: 'canonical-progress-1' } : null);
    }) as any);

    const response = await evaluateMission(missionRequest(missionKey) as any, {
      params: Promise.resolve({ courseSlug }),
    });
    expect(response.status).toBe(200);

    const evidence = missionCompletionEvidence(PROGRAM_ALIAS, {
      organizationId: 'org-a',
      courseProgress: [{ programSlug: PROGRAM, courseSlug: 'foundations-data', courseId: null }],
      courseraCourseProgress: [],
    });
    expect(evidence.completedCourseSlugs).toEqual(['foundations-data']);
  });

  // The legacy home's mission-teaser read went with the retired ?ui=legacy
  // home (WAP-195); the missions page read above is the live one. The alias
  // expansion every canonical read relies on stays pinned here.
  it('expands a canonical program slug to its historical aliases for mission reads', () => {
    expect(programSlugReadCandidates(PROGRAM)).toContain(PROGRAM_ALIAS);
  });

  it('does not disclose quiz answers for a removed v2 mission', async () => {
    const courseSlug = 'data-analytics-course-8';
    const missionKey = `${PROGRAM}:curriculum:${VERSION}:mission:${courseSlug}`;
    const request = new Request('http://localhost/api/skill-missions/quiz-check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ missionKey, questionIndex: 0, selectedIndex: 0 }),
    });

    const res = await checkQuiz(request as any, {
      params: Promise.resolve({ courseSlug }),
    });

    expect(res.status).toBe(404);
    expect(prisma.courseProgress.findFirst).not.toHaveBeenCalled();
  });

  it('returns 409 curriculum_version_mismatch when a stale mission key targets the assigned program and course', async () => {
    const courseSlug = 'data-analytics-course-1';
    const staleLegacyKey = `${PROGRAM}:mission:${courseSlug}`;

    const evalRes = await evaluateMission(missionRequest(staleLegacyKey) as any, {
      params: Promise.resolve({ courseSlug }),
    });
    expect(evalRes.status).toBe(409);
    expect((await evalRes.json()).code).toBe('curriculum_version_mismatch');

    const quizRes = await checkQuiz(new Request(
      `http://localhost/api/skill-missions/${courseSlug}/quiz-check`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ missionKey: staleLegacyKey, questionIndex: 0, selectedIndex: 0 }),
      },
    ) as any, { params: Promise.resolve({ courseSlug }) });
    expect(quizRes.status).toBe(409);
    expect((await quizRes.json()).code).toBe('curriculum_version_mismatch');
    expect(prisma.courseProgress.findFirst).not.toHaveBeenCalled();
  });

  it('allows a Coursera progress-backed learner awaiting formal CourseEnrollment to check quiz and evaluate, while blocking transferred foreign enrollments', async () => {
    const netSecProgram = 'cybersecurity-professional-certificate-google';
    const courseSlug = 'net-sec-course-1';
    const missionKey = `${netSecProgram}:mission:${courseSlug}`;

    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      organizationId: 'org-a',
      enrolledProgram: null,
      courseEnrollments: [],
      courseProgress: [{ programSlug: netSecProgram }],
      courseraCourseProgress: [],
    } as any);
    vi.mocked(prisma.courseProgress.findFirst).mockResolvedValue({ id: 'coursera-synced-1' } as any);

    const quizRes = await checkQuiz(new Request(
      `http://localhost/api/skill-missions/${courseSlug}/quiz-check`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ missionKey, questionIndex: 0, selectedIndex: 0 }),
      },
    ) as any, { params: Promise.resolve({ courseSlug }) });
    expect(quizRes.status).toBe(200);

    const evalRes = await evaluateMission(missionRequest(missionKey) as any, {
      params: Promise.resolve({ courseSlug }),
    });
    expect(evalRes.status).toBe(200);

    // A transferred learner with only a former-org enrollment must NOT fall back to legacy progress:
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      organizationId: 'org-b',
      enrolledProgram: null,
      courseEnrollments: [{ organizationId: 'org-a', programSlug: netSecProgram, curriculumVersion: 'legacy-v1', isPrimary: true }],
      courseProgress: [{ programSlug: netSecProgram }],
      courseraCourseProgress: [],
    } as any);
    const transferredQuizRes = await checkQuiz(new Request(
      `http://localhost/api/skill-missions/${courseSlug}/quiz-check`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ missionKey, questionIndex: 0, selectedIndex: 0 }),
      },
    ) as any, { params: Promise.resolve({ courseSlug }) });
    expect(transferredQuizRes.status).toBe(403);
  });

  it('orders progress-backed CourseProgress with null activity last', async () => {
    const courseSlug = 'data-analytics-course-1';
    await evaluateMission(missionRequest(`${PROGRAM}:curriculum:${VERSION}:mission:${courseSlug}`) as any, {
      params: Promise.resolve({ courseSlug }),
    });
    const select = vi.mocked(prisma.user.findUnique).mock.calls[0]?.[0]?.select as {
      courseProgress?: { orderBy?: unknown };
      courseraCourseProgress?: { orderBy?: unknown };
    };
    expect(select.courseProgress?.orderBy).toEqual([
      { lastActivityAt: { sort: 'desc', nulls: 'last' } },
      { completedAt: { sort: 'desc', nulls: 'last' } },
      { lastUpdatedAt: 'desc' },
    ]);
    expect(select.courseraCourseProgress?.orderBy).toEqual([
      { lastActivityTime: { sort: 'desc', nulls: 'last' } },
      { completionTime: { sort: 'desc', nulls: 'last' } },
      { lastSyncedAt: 'desc' },
    ]);
  });

  it('does not bind leftover undated Digital Literacy progress over dated Coursera activity', async () => {
    const courseSlug = 'data-analytics-course-1';
    const missionKey = `${PROGRAM}:mission:${courseSlug}`;
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      organizationId: 'org-a',
      enrolledProgram: null,
      courseEnrollments: [],
      courseProgress: Array.from({ length: 5 }, () => ({
        programSlug: 'digital-literacy-empowerment-class',
        lastActivityAt: null,
        completedAt: null,
      })),
      courseraCourseProgress: [{
        organizationId: 'org-a',
        programSlug: PROGRAM,
        isRemovedFromProgram: false,
        lastActivityTime: new Date('2026-12-21T12:00:00.000Z'),
      }],
    } as any);
    vi.mocked(prisma.courseProgress.findFirst).mockResolvedValue({ id: 'analytics-complete' } as any);

    const evalRes = await evaluateMission(missionRequest(missionKey) as any, {
      params: Promise.resolve({ courseSlug }),
    });
    expect(evalRes.status).toBe(200);
    expect(evaluateSkillMission).toHaveBeenCalledWith(expect.objectContaining({ programSlug: PROGRAM }));
  });
});
