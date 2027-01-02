import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  enrollmentFindMany: vi.fn(),
  rollupFindMany: vi.fn(),
  progressGroupBy: vi.fn(),
  courseraGroupBy: vi.fn(),
  userFindMany: vi.fn(),
  userUpdateMany: vi.fn(),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    courseEnrollment: { findMany: mocks.enrollmentFindMany },
    memberProgramProgress: { findMany: mocks.rollupFindMany },
    courseProgress: { groupBy: mocks.progressGroupBy },
    courseraCourseProgress: { groupBy: mocks.courseraGroupBy },
    user: {
      findMany: mocks.userFindMany,
      updateMany: mocks.userUpdateMany,
    },
  },
}));

import { getValidatedProgramCompletionSpec } from '@/lib/reporting/programCompletion';
import { LEGACY_CURRICULUM_VERSION } from '@/lib/content/programCurriculumManifest';
import { runStaleCourseraTrainingCheck } from '@/lib/member/staleTrainingCron';

const USER_ID = 'member-1';
const CANONICAL_PROGRAM = 'comptia-a-professional-certificate';
const LEGACY_PROGRAM = 'comptia-a-plus';
const SECOND_PROGRAM = 'digital-literacy-empowerment-class';
const completionSpec = getValidatedProgramCompletionSpec(
  CANONICAL_PROGRAM,
  LEGACY_CURRICULUM_VERSION,
);

if (!completionSpec) throw new Error('Expected CompTIA A+ validated completion spec');

describe('runStaleCourseraTrainingCheck completion truth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enrollmentFindMany.mockResolvedValue([
      {
        id: 'enrollment-1',
        userId: USER_ID,
        programSlug: CANONICAL_PROGRAM,
        curriculumVersion: LEGACY_CURRICULUM_VERSION,
        user: { courseraEnrollmentApproved: true },
      },
    ]);
    mocks.progressGroupBy.mockResolvedValue([]);
    mocks.courseraGroupBy.mockResolvedValue([]);
    mocks.userUpdateMany.mockResolvedValue({ count: 1 });
  });

  it('finds an exact X=Y completion stored under a historical alias', async () => {
    mocks.rollupFindMany.mockResolvedValue([
      {
        userId: USER_ID,
        programSlug: LEGACY_PROGRAM,
        coursesCompleted: completionSpec.totalCourses,
      },
    ]);
    mocks.userFindMany.mockResolvedValue([
      { id: USER_ID, staleTrainingDetectedAt: new Date('2026-08-01T00:00:00.000Z') },
    ]);

    const result = await runStaleCourseraTrainingCheck();

    expect(result).toMatchObject({ cleared: 1, newlyFlagged: 0 });
    expect(mocks.rollupFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: expect.arrayContaining([
            {
              userId: USER_ID,
              programSlug: {
                in: expect.arrayContaining([CANONICAL_PROGRAM, LEGACY_PROGRAM]),
              },
            },
          ]),
        },
      }),
    );
    expect(mocks.userUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { staleTrainingDetectedAt: null } }),
    );
  });

  it('does not treat averagePercent=100 as complete when X is less than Y', async () => {
    mocks.rollupFindMany.mockResolvedValue([
      {
        userId: USER_ID,
        programSlug: CANONICAL_PROGRAM,
        coursesCompleted: completionSpec.totalCourses - 1,
        averagePercent: 100,
      },
    ]);
    // Verified stale Coursera activity (older than stale cutoff, not unmapped zero-row).
    mocks.progressGroupBy.mockResolvedValue([
      {
        userId: USER_ID,
        programSlug: CANONICAL_PROGRAM,
        _max: { lastActivityAt: new Date('2026-01-01T00:00:00.000Z') },
      },
    ]);
    mocks.userFindMany.mockResolvedValue([
      { id: USER_ID, staleTrainingDetectedAt: null },
    ]);

    const result = await runStaleCourseraTrainingCheck();

    expect(result).toMatchObject({ newlyFlagged: 1, cleared: 0 });
    expect(mocks.userUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { staleTrainingDetectedAt: expect.any(Date) },
      }),
    );
  });

  describe('a member who last studied in November', () => {
    const NOVEMBER = new Date('2026-11-02T00:00:00.000Z');
    const flaggedAt = (staleTrainingDetectedAt: Date | null) =>
      mocks.userFindMany.mockResolvedValue([{ id: USER_ID, staleTrainingDetectedAt }]);

    beforeEach(() => {
      vi.useFakeTimers({ now: new Date('2026-12-23T12:30:00.000Z'), toFake: ['Date'] });
      mocks.rollupFindMany.mockResolvedValue([]);
      // The row was rewritten by tonight's Coursera sync.
      mocks.progressGroupBy.mockResolvedValue([
        {
          userId: USER_ID,
          programSlug: CANONICAL_PROGRAM,
          _max: { lastUpdatedAt: new Date(), lastActivityAt: NOVEMBER, completedAt: null },
        },
      ]);
    });
    afterEach(() => vi.useRealTimers());

    it('is flagged even though tonight\'s sync rewrote the row', async () => {
      flaggedAt(null);
      expect(await runStaleCourseraTrainingCheck()).toMatchObject({ newlyFlagged: 1, cleared: 0 });
    });

    it('does not lose an existing flag to the sync', async () => {
      flaggedAt(new Date('2026-12-01T00:00:00.000Z'));
      expect(await runStaleCourseraTrainingCheck()).toMatchObject({ cleared: 0, unchangedStale: 1 });
    });

    it('changes no flag when Coursera activity cannot be read', async () => {
      flaggedAt(null);
      mocks.courseraGroupBy.mockRejectedValue(new Error('db down'));
      await expect(runStaleCourseraTrainingCheck()).rejects.toThrow('db down');
      expect(mocks.userUpdateMany).not.toHaveBeenCalled();
    });

    it('is cleared by real Coursera study this week', async () => {
      flaggedAt(new Date('2026-12-01T00:00:00.000Z'));
      mocks.courseraGroupBy.mockResolvedValue([
        { userId: USER_ID, _max: { lastActivityTime: new Date('2026-12-21T00:00:00.000Z'), completionTime: null } },
      ]);
      expect(await runStaleCourseraTrainingCheck()).toMatchObject({ cleared: 1, unchangedStale: 0 });
    });
  });

  it.each(['complete', 'fresh'] as const)(
    'keeps a member stale when one program is stale and incomplete while another is %s',
    async (otherProgramState) => {
      mocks.enrollmentFindMany.mockResolvedValue([
        {
          id: 'enrollment-a',
          userId: USER_ID,
          programSlug: CANONICAL_PROGRAM,
          curriculumVersion: LEGACY_CURRICULUM_VERSION,
          user: { courseraEnrollmentApproved: true },
        },
        {
          id: 'enrollment-b',
          userId: USER_ID,
          programSlug: SECOND_PROGRAM,
          curriculumVersion: LEGACY_CURRICULUM_VERSION,
          user: { courseraEnrollmentApproved: true },
        },
      ]);
      mocks.rollupFindMany.mockResolvedValue(
        otherProgramState === 'complete'
          ? [
              {
                userId: USER_ID,
                programSlug: CANONICAL_PROGRAM,
                coursesCompleted: completionSpec.totalCourses,
              },
            ]
          : [],
      );
      mocks.progressGroupBy.mockResolvedValue(
        otherProgramState === 'fresh'
          ? [
              {
                userId: USER_ID,
                programSlug: CANONICAL_PROGRAM,
                _max: { lastActivityAt: new Date() },
              },
              {
                userId: USER_ID,
                programSlug: SECOND_PROGRAM,
                _max: { lastActivityAt: new Date('2026-01-01T00:00:00.000Z') },
              },
            ]
          : [
              {
                userId: USER_ID,
                programSlug: SECOND_PROGRAM,
                _max: { lastActivityAt: new Date('2026-01-01T00:00:00.000Z') },
              },
            ],
      );
      mocks.userFindMany.mockResolvedValue([
        { id: USER_ID, staleTrainingDetectedAt: new Date('2026-08-01T00:00:00.000Z') },
      ]);

      const result = await runStaleCourseraTrainingCheck();

      expect(result).toMatchObject({
        cleared: 0,
        newlyFlagged: 0,
        unchangedStale: 1,
      });
      // First detection date is preserved — never re-stamped daily so daysStale >= 14 triggers.
      expect(mocks.userUpdateMany).not.toHaveBeenCalled();
    },
  );

  it('checks every enrollment through deterministic cursor pagination beyond 500 rows', async () => {
    const firstPage = Array.from({ length: 500 }, (_, index) => ({
      id: `enrollment-${String(index).padStart(4, '0')}`,
      userId: `member-${String(index).padStart(4, '0')}`,
      programSlug: CANONICAL_PROGRAM,
      curriculumVersion: LEGACY_CURRICULUM_VERSION,
      user: { courseraEnrollmentApproved: true },
    }));
    const finalEnrollment = {
      id: 'enrollment-0500',
      userId: 'member-0500',
      programSlug: CANONICAL_PROGRAM,
      curriculumVersion: LEGACY_CURRICULUM_VERSION,
      user: { courseraEnrollmentApproved: true },
    };
    mocks.enrollmentFindMany
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce([finalEnrollment]);
    mocks.rollupFindMany.mockResolvedValue([]);
    mocks.progressGroupBy.mockResolvedValue(
      [...firstPage, finalEnrollment].map((enrollment) => ({
        userId: enrollment.userId,
        programSlug: CANONICAL_PROGRAM,
        _max: { lastActivityAt: new Date('2026-01-01T00:00:00.000Z') },
      })),
    );
    mocks.userFindMany.mockResolvedValue(
      [...firstPage, finalEnrollment].map((enrollment) => ({
        id: enrollment.userId,
        staleTrainingDetectedAt: null,
      })),
    );
    mocks.userUpdateMany.mockResolvedValue({ count: 501 });

    const result = await runStaleCourseraTrainingCheck();

    expect(result).toMatchObject({
      enrollmentsChecked: 501,
      newlyFlagged: 501,
      cleared: 0,
    });
    expect(mocks.enrollmentFindMany).toHaveBeenCalledTimes(2);
    expect(mocks.enrollmentFindMany.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        take: 500,
        orderBy: { id: 'asc' },
      }),
    );
    expect(mocks.enrollmentFindMany.mock.calls[0]?.[0]).not.toHaveProperty('cursor');
    expect(mocks.enrollmentFindMany.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        take: 500,
        orderBy: { id: 'asc' },
        cursor: { id: 'enrollment-0499' },
        skip: 1,
      }),
    );
  });

  it('never flags an unapproved enrollment even with old activity, and clears a pre-existing stale flag', async () => {
    mocks.enrollmentFindMany.mockResolvedValue([
      {
        id: 'enrollment-unapproved',
        userId: USER_ID,
        programSlug: CANONICAL_PROGRAM,
        curriculumVersion: LEGACY_CURRICULUM_VERSION,
        user: { courseraEnrollmentApproved: false },
      },
    ]);
    mocks.rollupFindMany.mockResolvedValue([]);
    mocks.progressGroupBy.mockResolvedValue([
      {
        userId: USER_ID,
        programSlug: CANONICAL_PROGRAM,
        _max: { lastActivityAt: new Date('2026-01-01T00:00:00.000Z') },
      },
    ]);
    mocks.userFindMany.mockResolvedValue([
      { id: USER_ID, staleTrainingDetectedAt: new Date('2026-08-01T00:00:00.000Z') },
    ]);

    const result = await runStaleCourseraTrainingCheck();

    expect(result).toEqual({
      enrollmentsChecked: 1,
      newlyFlagged: 0,
      cleared: 1,
      unchangedStale: 0,
    });
    expect(mocks.userUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.userUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: [USER_ID] }, staleTrainingDetectedAt: { not: null } },
      data: { staleTrainingDetectedAt: null },
    });
  });

  it('ignores removed Coursera report rows when checking active Coursera study', async () => {
    mocks.rollupFindMany.mockResolvedValue([]);
    mocks.userFindMany.mockResolvedValue([
      { id: USER_ID, staleTrainingDetectedAt: null },
    ]);
    mocks.courseraGroupBy.mockResolvedValue([
      { userId: USER_ID, _max: { lastActivityTime: new Date(), completionTime: null } },
    ]);

    const result = await runStaleCourseraTrainingCheck();

    expect(result).toMatchObject({ newlyFlagged: 0, cleared: 0, unchangedStale: 0 });
    expect(mocks.userUpdateMany).not.toHaveBeenCalled();
    expect(mocks.courseraGroupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ['userId'],
        where: { userId: { in: [USER_ID] }, isRemovedFromProgram: false },
      }),
    );
  });
});
