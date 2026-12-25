import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const mocks = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  findMany: vi.fn(),
  courseraAggregate: vi.fn(),
  getProgramBySlug: vi.fn(),
  loadValidatedProgramCourses: vi.fn(),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: { findUnique: mocks.userFindUnique },
    courseProgress: { findMany: mocks.findMany },
    courseraCourseProgress: { aggregate: mocks.courseraAggregate },
    // The rollup is rewritten by every sync; nothing may read it as activity.
    memberProgramProgress: { findFirst: async () => ({ lastUpdatedAt: new Date('2026-12-23T06:00:00.000Z') }) },
  },
}));

vi.mock('@/lib/content/programs', () => ({
  getProgramBySlug: mocks.getProgramBySlug,
}));

vi.mock('@/lib/coursera/programCourseList', () => ({
  loadValidatedProgramCourses: mocks.loadValidatedProgramCourses,
}));

import { loadMemberProgramTrainingView } from '@/lib/member/memberProgramTrainingView';
import type { LearnerProgressByContent } from '@/lib/coursera/learnerProgress';

describe('loadMemberProgramTrainingView canonical reads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.userFindUnique.mockResolvedValue({
      organizationId: 'org-1',
      courseEnrollments: [],
    });
    mocks.getProgramBySlug.mockImplementation((slug: string) => {
      if (slug === 'data-analytics-professional-certificate-google') {
        return {
          slug,
          title: 'Management Analyst & Business Intelligence',
          courses: [
            { slug: 'management-1', name: 'Management 1', estimatedHours: 10, courseraCourseId: 'management-id-1' },
            { slug: 'management-2', name: 'Management 2', estimatedHours: 10, courseraCourseId: 'management-id-2' },
          ],
        };
      }

      return {
        slug: 'comptia-a-professional-certificate',
        title: 'CompTIA A+',
        courses: [
          { slug: 'course-1', name: 'Course 1', estimatedHours: 10, courseraCourseId: 'id-1' },
          { slug: 'course-2', name: 'Course 2', estimatedHours: 10, courseraCourseId: 'id-2' },
        ],
      };
    });
    mocks.loadValidatedProgramCourses.mockImplementation(async ({ programSlug }: { programSlug: string }) => ({
      courses: programSlug === 'data-analytics-professional-certificate-google'
        ? [
            { slug: 'management-1', name: 'Management 1', estimatedHours: 10, courseraCourseId: 'management-id-1' },
            { slug: 'management-2', name: 'Management 2', estimatedHours: 10, courseraCourseId: 'management-id-2' },
          ]
        : [
            { slug: 'course-1', name: 'Course 1', estimatedHours: 10, courseraCourseId: 'id-1' },
            { slug: 'course-2', name: 'Course 2', estimatedHours: 10, courseraCourseId: 'id-2' },
          ],
    }));
    mocks.courseraAggregate.mockResolvedValue({ _max: { lastActivityTime: null, completionTime: null } });
    mocks.findMany.mockResolvedValue([
      {
        programSlug: 'comptia-a-plus',
        courseSlug: 'course-1',
        courseId: 'id-1',
        status: 'COMPLETED',
        percentComplete: 100,
        scoreScaled: null,
        lastActivityAt: new Date('2026-08-29T12:00:00.000Z'),
        lastUpdatedAt: new Date('2026-08-29T12:00:00.000Z'),
      },
    ]);
  });

  it('finds legacy alias rows when enrollment already uses the canonical slug', async () => {
    const result = await loadMemberProgramTrainingView({
      userId: 'member-1',
      programSlug: 'comptia-a-professional-certificate',
      readOnlyAudit: true,
    });

    const queriedSlugs = mocks.findMany.mock.calls[0]?.[0]?.where?.programSlug?.in as string[];
    expect(queriedSlugs).toContain('comptia-a-professional-certificate');
    expect(queriedSlugs).toContain('comptia-a-plus');
    expect(result?.completedCount).toBe(1);
    expect(result?.totalCourses).toBe(2);
    expect(result?.progressPercentDisplay).toBe(50);
    expect(result?.allCoursesComplete).toBe(false);
  });

  it('uses the primary CourseEnrollment when User.enrolledProgram is stale', async () => {
    mocks.userFindUnique.mockResolvedValue({
      organizationId: 'org-1',
      courseEnrollments: [
        {
          organizationId: 'former-org',
          programSlug: 'comptia-a-professional-certificate',
          curriculumVersion: 'legacy-v1',
          isPrimary: true,
        },
        {
          organizationId: 'org-1',
          programSlug: 'data-analytics-professional-certificate-google',
          curriculumVersion: '2026-approved-v2',
          isPrimary: true,
        },
      ],
    });
    mocks.findMany.mockResolvedValue([
      {
        programSlug: 'data-analytics-professional-certificate-google',
        courseSlug: 'management-1',
        courseId: 'management-id-1',
        status: 'COMPLETED',
        percentComplete: 100,
        scoreScaled: null,
        lastActivityAt: new Date('2026-08-29T12:00:00.000Z'),
        lastUpdatedAt: new Date('2026-08-29T12:00:00.000Z'),
      },
    ]);

    const result = await loadMemberProgramTrainingView({
      userId: 'member-stale-pointer',
      programSlug: 'comptia-a-professional-certificate',
      readOnlyAudit: true,
    });

    const enrollmentRead = mocks.userFindUnique.mock.calls[0]?.[0]?.select?.courseEnrollments;
    expect(enrollmentRead).not.toHaveProperty('where');
    expect(enrollmentRead).not.toHaveProperty('take');
    expect(mocks.getProgramBySlug).toHaveBeenCalledWith(
      'data-analytics-professional-certificate-google',
    );
    expect(mocks.loadValidatedProgramCourses).toHaveBeenCalledWith(
      expect.objectContaining({
        programSlug: 'data-analytics-professional-certificate-google',
        curriculumVersion: '2026-approved-v2',
      }),
    );
    expect(enrollmentRead.select.organizationId).toBe(true);
    const queriedSlugs = mocks.findMany.mock.calls[0]?.[0]?.where?.programSlug?.in as string[];
    expect(queriedSlugs).toContain('data-analytics-professional-certificate-google');
    expect(result?.completedCount).toBe(1);
    expect(result?.totalCourses).toBe(2);
    expect(result?.progressPercentDisplay).toBe(50);
  });

  it('carries partial provider coverage to the view while keeping local and observed course facts', async () => {
    const b4bProgress: LearnerProgressByContent = new Map([
      ['id-2', {
        contentId: 'id-2', contentType: 'Course', programId: 'P1',
        isCompleted: false, overallProgress: 37, lastActivityAt: null,
      }],
    ]);
    b4bProgress.coverage = 'capped';
    const result = await loadMemberProgramTrainingView({
      userId: 'member-1',
      programSlug: 'comptia-a-professional-certificate',
      b4bProgress,
      readOnlyAudit: true,
    });

    expect(result).toMatchObject({
      providerCoverage: 'capped',
      authoritativeProviderPercent: null,
      completedCount: 1,
      progressPercentDisplay: 69,
    });
  });

  describe('last training activity', () => {
    const studied = new Date('2026-11-02T12:00:00.000Z');
    const syncedTonight = new Date('2026-12-23T06:00:00.000Z');
    const courseRow = (dates: { lastActivityAt: Date | null; completedAt?: Date | null }) => ({
      programSlug: 'comptia-a-plus',
      courseSlug: 'course-1',
      courseId: 'id-1',
      status: 'IN_PROGRESS',
      percentComplete: 40,
      scoreScaled: null,
      completedAt: null,
      lastUpdatedAt: syncedTonight,
      ...dates,
    });
    const lastActivity = async (b4bProgress?: LearnerProgressByContent) =>
      (await loadMemberProgramTrainingView({
        userId: 'member-1',
        programSlug: 'comptia-a-professional-certificate',
        b4bProgress,
      }))?.lastTrainingActivityAt;

    it('stays on the day the learner studied when tonight\'s sync rewrites the row', async () => {
      mocks.findMany.mockResolvedValue([courseRow({ lastActivityAt: studied })]);
      expect(await lastActivity()).toEqual(studied);
    });

    it('is unknown, not tonight, when the row has never had a learner date', async () => {
      mocks.findMany.mockResolvedValue([courseRow({ lastActivityAt: null })]);
      expect(await lastActivity()).toBeNull();
    });

    it('uses the newest learner date from any Coursera source', async () => {
      const day = (n: number) => new Date(Date.UTC(2026, 11, n));
      mocks.findMany.mockResolvedValue([courseRow({ lastActivityAt: studied, completedAt: day(1) })]);
      expect(await lastActivity()).toEqual(day(1));

      mocks.courseraAggregate.mockResolvedValue({ _max: { lastActivityTime: day(5), completionTime: null } });
      expect(await lastActivity()).toEqual(day(5));

      mocks.courseraAggregate.mockResolvedValue({ _max: { lastActivityTime: day(5), completionTime: day(7) } });
      expect(await lastActivity()).toEqual(day(7));
      expect(mocks.courseraAggregate).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { userId: 'member-1', organizationId: 'org-1' } }),
      );

      expect(await lastActivity(new Map([
        ['id-2', {
          contentId: 'id-2', contentType: 'Course' as const, programId: 'P1',
          isCompleted: false, overallProgress: 10, lastActivityAt: day(9),
        }],
      ]))).toEqual(day(9));
    });

    it('fails, rather than report an older date, when the Coursera report cannot be read', async () => {
      mocks.findMany.mockResolvedValue([courseRow({ lastActivityAt: studied })]);
      mocks.courseraAggregate.mockRejectedValue(new Error('db down'));
      await expect(lastActivity()).rejects.toThrow('db down');
    });
  });

  it('does not read a syllabus or progress from a former organization enrollment', async () => {
    const programSlug = 'comptia-a-professional-certificate';
    mocks.userFindUnique.mockResolvedValue({
      organizationId: 'org-1',
      courseEnrollments: [
        { organizationId: 'former-org', programSlug, curriculumVersion: 'legacy-v1', isPrimary: true },
      ],
    });
    expect(await loadMemberProgramTrainingView({ userId: 'member-transfer', programSlug })).toBeNull();
    expect(mocks.loadValidatedProgramCourses).not.toHaveBeenCalled();
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it('does not infer legacy when unrelated non-primary enrollment rows exist', async () => {
    mocks.userFindUnique.mockResolvedValue({
      organizationId: 'org-1',
      courseEnrollments: [
        {
          organizationId: 'org-1',
          programSlug: 'data-analytics-professional-certificate-google',
          curriculumVersion: '2026-approved-v2',
          isPrimary: false,
        },
      ],
    });

    const result = await loadMemberProgramTrainingView({
      userId: 'member-ambiguous-assignment',
      programSlug: 'comptia-a-professional-certificate',
    });

    expect(result).toBeNull();
    expect(mocks.loadValidatedProgramCourses).not.toHaveBeenCalled();
    expect(mocks.findMany).not.toHaveBeenCalled();
  });
});
