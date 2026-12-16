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
    user: { findUnique: vi.fn() },
    courseProgress: { findMany: vi.fn() },
    courseraCourseProgress: { findMany: vi.fn() },
    memberEvent: { count: vi.fn(), create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(async () => []) },
  },
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: vi.fn(async () => ({ success: true })),
}));

vi.mock('@/lib/ai/skillMissionEval', () => ({
  MissionEvalUnavailableError: class MissionEvalUnavailableError extends Error {},
  evaluateSkillMission: vi.fn(),
  saveMissionArtifact: vi.fn(async () => 'ai-result-1'),
  discardMissionArtifact: vi.fn(async () => undefined),
}));

import { POST as evaluateMission } from '@/app/api/skill-missions/[courseSlug]/evaluate/route';
import { POST as checkQuiz } from '@/app/api/skill-missions/[courseSlug]/quiz-check/route';
import { getUser } from '@/lib/auth/server';
import { prisma } from '@/lib/db/prisma';
import { evaluateSkillMission } from '@/lib/ai/skillMissionEval';
import { findCuratedCollection } from '@/lib/content/coursera/curatedCollections';
import { loadAssignedMissionProgress } from '@/lib/member/skillMissionAccess';
import { loadSkillMissionSummary } from '@/lib/member/skillMissions';
import {
  programSlugReadCandidates,
  programSlugsEquivalent,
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
    vi.mocked(prisma.courseProgress.findMany).mockResolvedValue([]);
    vi.mocked(prisma.memberEvent.count).mockResolvedValue(0);
    vi.mocked(prisma.memberEvent.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.memberEvent.create).mockResolvedValue({} as any);
    vi.mocked(evaluateSkillMission).mockResolvedValue({
      verdict: 'passed',
      coachingNote: 'Clear evidence.',
      starStory: 'A concise STAR story.',
      resumeBullet: 'Delivered a measurable result.',
      skillsUnlocked: ['Analysis'],
    });
  });

  const completed = (programSlug = PROGRAM, courseSlug = 'foundations-data', courseId: string | null = null) =>
    ({ programSlug, courseSlug, courseId, status: 'COMPLETED', percentComplete: 100, scoreScaled: null });

  describe('Coursera-only mission eligibility', () => {
    const programSlug = 'cybersecurity-professional-certificate-google';
    const curriculumVersion = 'legacy-v1';
    const organizationId = 'org-a';
    const courseSlug = 'cybersecurity-course-1';
    const missionKey = `${programSlug}:mission:${courseSlug}`;
    const context = { params: Promise.resolve({ courseSlug }) };
    const provider = (slug = 'foundations-of-cybersecurity') => ({
      programSlug, organizationId, userId: USER_ID, collectionId: '81uci',
      courseraCourseId: `Course~${findCuratedCollection('81uci')!.courses.find(c => c.slug === slug)!.courseId}`,
      isCompleted: true, isRemovedFromProgram: false, overallProgress: 100, courseGrade: null,
    });
    const quiz = (selectedIndex: number, slug = courseSlug) => checkQuiz(new Request('http://localhost/quiz-check', {
      method: 'POST', body: JSON.stringify({ missionKey: `${programSlug}:mission:${slug}`, questionIndex: 0, selectedIndex, completed: true }),
    }) as never, { params: Promise.resolve({ courseSlug: slug }) });
    const evaluate = () => evaluateMission(missionRequest(missionKey) as never, context);
    beforeEach(() => {
      vi.mocked(prisma.user.findUnique).mockResolvedValue({ ...assignment(curriculumVersion, programSlug), organizationId } as never);
      vi.mocked(prisma.courseraCourseProgress.findMany).mockResolvedValue([provider()] as never);
    });

    it('grades all four choices for the same mission the hub shows ready', async () => {
      const evidence = await loadAssignedMissionProgress(USER_ID, programSlug);
      expect(evidence).not.toBeNull();
      const summary = await loadSkillMissionSummary({ userId: USER_ID, ...evidence! });
      expect(summary?.missions[0]).toMatchObject({ key: missionKey, status: 'ready' });
      const responses = [];
      for (const index of [0, 1, 2, 3]) responses.push(await quiz(index));
      expect(responses.map(r => r.status)).toEqual([200, 200, 200, 200]);
      const grades = await Promise.all(responses.map(r => r.json()));
      expect(grades.map(g => g.correct)).toEqual([false, true, false, false]);
      expect(prisma.memberEvent.create).not.toHaveBeenCalled();
    });

    it('allows full evaluation using scoped provider evidence and preserves the mission key', async () => {
      const result = await evaluate();
      expect(result.status).toBe(200);
      expect(evaluateSkillMission).toHaveBeenCalledWith(expect.objectContaining({
        userId: USER_ID, missionKey, programSlug, courseSlug: 'foundations-of-cybersecurity', quizCorrectCount: 0,
      }));
      expect(prisma.courseraCourseProgress.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ userId: USER_ID, organizationId, programSlug: { in: [programSlug] } }),
        orderBy: expect.arrayContaining([{ lastSyncedAt: 'desc' }]),
      }));
    });

    it.each([[4, 'linux-and-sql'], [6, 'detection-and-response'], [7, 'automate-cybersecurity-tasks-with-python']] as const)(
      'binds mission %i to its collection course %s only', async (n, slug) => {
        vi.mocked(prisma.courseraCourseProgress.findMany).mockResolvedValue([provider(slug)] as never);
        expect((await quiz(0, `cybersecurity-course-${n}`)).status).toBe(200);
        expect((await quiz(0)).status).toBe(403);
      },
    );

    it('accepts a local ID under a stale slug or an ID-less legacy slug but not a retired ID', async () => {
      vi.mocked(prisma.courseraCourseProgress.findMany).mockResolvedValue([]);
      for (const [slug, id, status] of [
        ['stale', provider().courseraCourseId, 200], [courseSlug, null, 200],
        ['foundations-of-cybersecurity', 'retired-id', 403], [courseSlug, 'retired-id', 403],
      ] as const) {
        vi.mocked(prisma.courseProgress.findMany).mockResolvedValue([completed(programSlug, slug, id)] as never);
        expect((await quiz(0)).status).toBe(status);
      }
    });

    it('rejects a progress-only program without enrollment even with saved evidence', async () => {
      vi.mocked(prisma.user.findUnique).mockResolvedValue({ organizationId, enrolledProgram: null, courseEnrollments: [] } as never);
      expect(await loadAssignedMissionProgress(USER_ID, programSlug)).toBeNull();
      expect((await quiz(0)).status).toBe(403);
      expect((await evaluate()).status).toBe(403);
      expect(prisma.courseraCourseProgress.findMany).not.toHaveBeenCalled();
    });

    it.each([
      ['partial', [{ ...provider(), isCompleted: false, overallProgress: 99 }, provider()]],
      ['unconfirmed 100%', [{ ...provider(), isCompleted: false }]],
      ['removed', [{ ...provider(), isRemovedFromProgram: true }]],
      ['wrong program', [{ ...provider(), programSlug: PROGRAM }]],
      ['wrong collection', [{ ...provider(), collectionId: 'LVE2h' }]],
      ['different course', [provider('comptia-network')]],
      ['no progress', []],
    ] as const)('refuses %s before answers, attempts or coaching', async (_, rows) => {
      vi.mocked(prisma.courseraCourseProgress.findMany).mockResolvedValue(rows as never);
      for (const response of [await quiz(1), await evaluate()]) {
        expect(response.status).toBe(403);
        const body = await response.json();
        expect(body.code).toBe('course_incomplete');
        expect(body).not.toHaveProperty('correctIndex');
        expect(body).not.toHaveProperty('explanation');
      }
      expect(prisma.memberEvent.create).not.toHaveBeenCalled();
      expect(evaluateSkillMission).not.toHaveBeenCalled();
    });
  });

  it('unlocks the IBM capstone only from completion in its assigned program and keeps the historic event identity', async () => {
    const programSlug = 'it-support-professional-certificate-ibm';
    const courseSlug = 'it-support-course-7';
    const missionKey = `${programSlug}:mission:${courseSlug}`;
    vi.mocked(prisma.user.findUnique).mockResolvedValue(assignment('legacy-v1', programSlug) as any);
    let storedProgram = programSlug;
    vi.mocked(prisma.courseProgress.findMany).mockImplementation((async (query: any) => {
      return query.where.userId === USER_ID && query.where.programSlug.in.includes(storedProgram)
        ? [completed(storedProgram, 'technical-support-case-studies')] : [];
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
    expect(prisma.courseProgress.findMany).not.toHaveBeenCalled();
    expect(prisma.memberEvent.count).not.toHaveBeenCalled();
    expect(prisma.memberEvent.create).not.toHaveBeenCalled();
    expect(evaluateSkillMission).not.toHaveBeenCalled();
  });

  it('accepts an assigned v2 mission using canonical completion and version-scoped events', async () => {
    const courseSlug = 'data-analytics-course-1';
    const missionKey = `${PROGRAM}:curriculum:${VERSION}:mission:${courseSlug}`;
    vi.mocked(prisma.courseProgress.findMany).mockResolvedValue([completed()] as never);

    const res = await evaluateMission(missionRequest(missionKey) as any, {
      params: Promise.resolve({ courseSlug }),
    });

    expect(res.status).toBe(200);
    expect(prisma.courseProgress.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: USER_ID,
          programSlug: { in: programSlugReadCandidates(PROGRAM) },
        }),
        select: expect.objectContaining({
          courseSlug: true, courseId: true, status: true,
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
    expect(prisma.courseProgress.findMany).not.toHaveBeenCalled();
    expect(prisma.memberEvent.create).not.toHaveBeenCalled();
  });

  it('accepts alias-backed progress for both mission mutation reads', async () => {
    const courseSlug = 'data-analytics-course-1';
    const missionKey = `${PROGRAM}:curriculum:${VERSION}:mission:${courseSlug}`;
    vi.mocked(prisma.courseProgress.findMany).mockImplementation((async (query: any) => {
      const candidates = query.where.programSlug?.in ?? [];
      return candidates.includes(PROGRAM_ALIAS) ? [completed(PROGRAM_ALIAS)] : [];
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
    expect(prisma.courseProgress.findMany).toHaveBeenCalledTimes(2);
    for (const [query] of vi.mocked(prisma.courseProgress.findMany).mock.calls) {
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
    vi.mocked(prisma.courseProgress.findMany).mockImplementation(((query: any) => {
      const storedProgramSlug = PROGRAM;
      const requestedProgram = query.where.programSlug;
      const matches = typeof requestedProgram === 'string'
        ? requestedProgram === storedProgramSlug
        : requestedProgram?.in?.includes(storedProgramSlug);
      return Promise.resolve(matches ? [completed()] : []);
    }) as any);

    const response = await evaluateMission(missionRequest(missionKey) as any, {
      params: Promise.resolve({ courseSlug }),
    });
    expect(response.status).toBe(200);

    const storedProgress = [{
      programSlug: PROGRAM,
      courseSlug: 'foundations-data',
    }];
    expect(
      storedProgress.filter((row) => programSlugsEquivalent(row.programSlug, PROGRAM_ALIAS)),
    ).toHaveLength(1);

    expect((await loadAssignedMissionProgress(USER_ID, PROGRAM_ALIAS))?.completedCourseSlugs).toEqual(['foundations-data']);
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
    expect(prisma.courseProgress.findMany).not.toHaveBeenCalled();
  });
});
