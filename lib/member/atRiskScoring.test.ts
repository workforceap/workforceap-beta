import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: { findUnique: vi.fn(), findMany: vi.fn().mockResolvedValue([]) },
    message: { findFirst: vi.fn().mockResolvedValue(null) },
  },
}));

vi.mock('@/lib/content/courseraDiscoveredCatalog', () => ({
  DISCOVERED_COURSERA_PROGRAMS: {},
}));

vi.mock('@/lib/coursera/learnerProgress', () => ({
  fetchLearnerProgressFromB4B: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock('@/lib/member/memberEngagementSignals', () => ({
  getMemberEngagementSignals: vi.fn().mockResolvedValue({
    hasResume: true,
    jobApplicationCount: 0,
    counselorUnreadCount: 0,
    weeklyRecapUnopened: false,
    lastLoginAt: new Date(), // active login — isolates the course-activity factor
  }),
}));

const mockLoadTrainingView = vi.fn();
vi.mock('@/lib/member/memberProgramTrainingView', () => ({
  loadMemberProgramTrainingView: (...args: unknown[]) => mockLoadTrainingView(...args),
}));

import { prisma } from '@/lib/db/prisma';
import { MEMBER_ONLY_WHERE } from '@/lib/admin/memberOnlyWhere';
import { getMemberEngagementSignals } from '@/lib/member/memberEngagementSignals';
import {
  AT_RISK_SCORING_POPULATION_WHERE,
  calculateAllAtRiskScores,
  calculateAtRiskScore,
  classifyMember,
} from './atRiskScoring';

describe('nightly scoring population', () => {
  it('scores only enrolled member-role accounts that are not yet placed', async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([]);
    expect(await calculateAllAtRiskScores()).toEqual({ scores: [], unscoredUserIds: [] });
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: AT_RISK_SCORING_POPULATION_WHERE, select: { id: true } }),
    );
    // At risk = not active lately AND in a program, members only: the table
    // must not fill with alerts the read side ignores (Mike, 2026-09-20).
    expect(AT_RISK_SCORING_POPULATION_WHERE).toMatchObject({
      deletedAt: null,
      enrolledProgram: { not: null },
      placementRecord: null,
      ...MEMBER_ONLY_WHERE,
    });
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('names the members it could not score: a failed lookup, and anyone past the cap', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ids = Array.from({ length: 1001 }, (_, i) => ({ id: `m${i}` }));
    vi.mocked(prisma.user.findMany)
      .mockResolvedValueOnce(ids.slice(0, 1000) as never)
      .mockResolvedValueOnce(ids.slice(1000) as never);
    vi.mocked(prisma.message.findFirst).mockResolvedValue({ createdAt: new Date() } as never);
    vi.mocked(prisma.user.findUnique).mockImplementation((async ({ where }: { where: { id: string } }) => {
      if (where.id === 'm3') throw new Error('db down');
      return { ...baseUser(), id: where.id };
    }) as never);

    const { scores, unscoredUserIds } = await calculateAllAtRiskScores();

    expect(scores).toHaveLength(499);
    expect(prisma.user.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: { id: 'm999' }, skip: 1 }));
    expect(new Set(unscoredUserIds)).toEqual(new Set(['m3', ...ids.slice(500).map((m) => m.id)]));
    error.mockRestore();
  });
});

function baseUser() {
  return {
    id: 'u1',
    email: 'member@example.com',
    enrolledProgram: 'cna',
    courseEnrollments: [],
    assessmentCompleted: true,
    createdAt: new Date('2026-01-01'),
    profile: { resumeOriginalPath: 'resume.pdf', resumeEnhancedPath: null },
    _count: { jobApplications: 1 },
  };
}

function daysAgo(n: number): Date {
  return new Date(Date.now() - n * 24 * 60 * 60 * 1000);
}

describe('calculateAtRiskScore — course activity gap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.findUnique).mockResolvedValue(baseUser() as any);
    vi.mocked(prisma.message.findFirst).mockResolvedValue({ createdAt: new Date() } as any);
  });

  it('applies no course-activity penalty when active within 7 days', async () => {
    mockLoadTrainingView.mockResolvedValue({
      hasStartedTraining: true,
      allCoursesComplete: false,
      lastTrainingActivityAt: daysAgo(2),
    });

    const result = await calculateAtRiskScore('u1');
    expect(result.factors.find((f) => f.name.startsWith('NO_COURSE_ACTIVITY'))).toBeUndefined();
  });

  it('applies the 7-day tier weight (15) at 7-13 days idle', async () => {
    mockLoadTrainingView.mockResolvedValue({
      hasStartedTraining: true,
      allCoursesComplete: false,
      lastTrainingActivityAt: daysAgo(9),
    });

    const result = await calculateAtRiskScore('u1');
    const factor = result.factors.find((f) => f.name === 'NO_COURSE_ACTIVITY_7_DAYS');
    expect(factor?.weight).toBe(15);
  });

  it('applies the 30-day tier weight (35), not the 7- or 14-day tier, at 40 days idle', async () => {
    mockLoadTrainingView.mockResolvedValue({
      hasStartedTraining: true,
      allCoursesComplete: false,
      lastTrainingActivityAt: daysAgo(40),
    });

    const result = await calculateAtRiskScore('u1');
    expect(result.factors.filter((f) => f.name.startsWith('NO_COURSE_ACTIVITY'))).toHaveLength(1);
    expect(result.factors.find((f) => f.name === 'NO_COURSE_ACTIVITY_30_DAYS')?.weight).toBe(35);
  });

  it('does not apply the gap factor once all courses are complete', async () => {
    mockLoadTrainingView.mockResolvedValue({
      hasStartedTraining: true,
      allCoursesComplete: true,
      lastTrainingActivityAt: daysAgo(90),
    });

    const result = await calculateAtRiskScore('u1');
    expect(result.factors.find((f) => f.name.startsWith('NO_COURSE_ACTIVITY'))).toBeUndefined();
  });

});


describe('funding-pending training assignment', () => {
  it('does not count an unapproved seat as a failure to start training', async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ ...baseUser(), courseraEnrollmentApproved: false } as never);
    vi.mocked(prisma.message.findFirst).mockResolvedValue({ createdAt: new Date() } as never);
    mockLoadTrainingView.mockResolvedValue({ hasStartedTraining: false, allCoursesComplete: false, lastTrainingActivityAt: null });
    const result = await calculateAtRiskScore('u1');
    expect(result.factors.some((factor) => factor.name === 'INCOMPLETE_FIRST_COURSE')).toBe(false);
  });

  it('retains the non-start factor after enrollment is approved', async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ ...baseUser(), courseraEnrollmentApproved: true } as never);
    vi.mocked(prisma.message.findFirst).mockResolvedValue({ createdAt: new Date() } as never);
    mockLoadTrainingView.mockResolvedValue({ hasStartedTraining: false, allCoursesComplete: false, lastTrainingActivityAt: null });
    const result = await calculateAtRiskScore('u1');
    expect(result.factors.find((factor) => factor.name === 'INCOMPLETE_FIRST_COURSE')?.weight).toBe(20);
  });

  it('preserves real inactivity evidence for a legacy learner who has already started', async () => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ ...baseUser(), courseraEnrollmentApproved: false } as never);
    vi.mocked(prisma.message.findFirst).mockResolvedValue({ createdAt: new Date() } as never);
    mockLoadTrainingView.mockResolvedValue({ hasStartedTraining: true, allCoursesComplete: false, lastTrainingActivityAt: daysAgo(20) });
    const result = await calculateAtRiskScore('u1');
    expect(result.factors.find((factor) => factor.name === 'NO_COURSE_ACTIVITY_14_DAYS')?.weight).toBe(25);
  });
});

describe('calculateAtRiskScore — Coursera training activity vs portal login recency', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.findUnique).mockResolvedValue(baseUser() as never);
    vi.mocked(prisma.message.findFirst).mockResolvedValue({ createdAt: new Date() } as never);
  });

  it('suppresses NO_LOGIN_7_DAYS and NO_LOGIN_14_DAYS and updates lastActivityAt when learner studied on Coursera 1 day ago without portal login', async () => {
    const courseraTouch = daysAgo(1);
    vi.mocked(getMemberEngagementSignals).mockResolvedValueOnce({
      hasResume: true,
      jobApplicationCount: 1,
      counselorUnreadCount: 0,
      weeklyRecapUnopened: false,
      lastLoginAt: daysAgo(21),
    });
    mockLoadTrainingView.mockResolvedValueOnce({
      hasStartedTraining: true,
      allCoursesComplete: false,
      lastTrainingActivityAt: courseraTouch,
    });

    const result = await calculateAtRiskScore('u1');
    expect(result.factors.some((f) => f.name === 'NO_LOGIN_7_DAYS' || f.name === 'NO_LOGIN_14_DAYS')).toBe(false);
    expect(result.lastActivityAt).toEqual(courseraTouch);
    expect(result.score).toBe(0);
  });

  it('still applies NO_LOGIN_14_DAYS and NO_COURSE_ACTIVITY_14_DAYS when both portal login and Coursera training are idle', async () => {
    vi.mocked(getMemberEngagementSignals).mockResolvedValueOnce({
      hasResume: true,
      jobApplicationCount: 1,
      counselorUnreadCount: 0,
      weeklyRecapUnopened: false,
      lastLoginAt: daysAgo(16),
    });
    mockLoadTrainingView.mockResolvedValueOnce({
      hasStartedTraining: true,
      allCoursesComplete: false,
      lastTrainingActivityAt: daysAgo(16),
    });

    const result = await calculateAtRiskScore('u1');
    expect(result.factors.some((f) => f.name === 'NO_LOGIN_14_DAYS')).toBe(true);
    expect(result.factors.some((f) => f.name === 'NO_COURSE_ACTIVITY_14_DAYS')).toBe(true);
  });
});

describe('classifyMember — Coursera study suppresses portal-login yellow/red nudges', () => {
  it('keeps learner green with Active 1d ago when studying on Coursera 1 day ago with no portal login', () => {
    const res = classifyMember({
      userId: 'u1',
      lastLoginAt: null,
      staleTrainingDetectedAt: null,
      lastTrainingActivityAt: daysAgo(1),
      allCoursesComplete: false,
      earliestCertEarnedAt: null,
      jobApplicationCount: 0,
    });

    expect(res.tier).toBe('green');
    expect(res.reasons).toEqual(['Active 1d ago']);
  });

  it('keeps learner green when portal login was 5 days ago (or 12 days ago) but Coursera training was 2 days ago', () => {
    const fiveDayLogin = classifyMember({
      userId: 'u1',
      lastLoginAt: daysAgo(5),
      staleTrainingDetectedAt: null,
      lastTrainingActivityAt: daysAgo(2),
      allCoursesComplete: false,
      earliestCertEarnedAt: null,
      jobApplicationCount: 0,
    });
    expect(fiveDayLogin.tier).toBe('green');
    expect(fiveDayLogin.reasons).toEqual(['Active 2d ago']);

    const twelveDayLogin = classifyMember({
      userId: 'u1',
      lastLoginAt: daysAgo(12),
      staleTrainingDetectedAt: null,
      lastTrainingActivityAt: daysAgo(2),
      allCoursesComplete: false,
      earliestCertEarnedAt: null,
      jobApplicationCount: 0,
    });
    expect(twelveDayLogin.tier).toBe('green');
    expect(twelveDayLogin.reasons).toEqual(['Active 2d ago']);
  });

  it('flags yellow and red when both portal login and Coursera training are idle', () => {
    const yellowRes = classifyMember({
      userId: 'u1',
      lastLoginAt: daysAgo(4),
      staleTrainingDetectedAt: null,
      lastTrainingActivityAt: daysAgo(4),
      allCoursesComplete: false,
      earliestCertEarnedAt: null,
      jobApplicationCount: 0,
    });
    expect(yellowRes.tier).toBe('yellow');
    expect(yellowRes.reasons).toContain('4 days since last login');

    const redRes = classifyMember({
      userId: 'u1',
      lastLoginAt: daysAgo(10),
      staleTrainingDetectedAt: null,
      lastTrainingActivityAt: daysAgo(10),
      allCoursesComplete: false,
      earliestCertEarnedAt: null,
      jobApplicationCount: 0,
    });
    expect(redRes.tier).toBe('red');
    expect(redRes.reasons).toContain('No login in 10 days');
  });

  it.each([14, 40, null])('sends a member idle %s days to counselor review, never the automatic yellow check-in', (days) => {
    const last = days === null ? null : daysAgo(days);
    const result = classifyMember({
      userId: 'u1',
      lastLoginAt: last,
      staleTrainingDetectedAt: null,
      lastTrainingActivityAt: last,
      allCoursesComplete: false,
      earliestCertEarnedAt: null,
      jobApplicationCount: 0,
    });
    expect(result.tier).toBe('red');
  });

  it('stays monotonic: Coursera 4 days ago is yellow whether the portal login is 5 days, 12 days, or never', () => {
    for (const lastLoginAt of [daysAgo(5), daysAgo(12), null]) {
      const res = classifyMember({
        userId: 'u1',
        lastLoginAt,
        staleTrainingDetectedAt: null,
        lastTrainingActivityAt: daysAgo(4),
        allCoursesComplete: false,
        earliestCertEarnedAt: null,
        jobApplicationCount: 0,
      });
      expect(res.tier).toBe('yellow');
    }
    const neverLoggedIn = classifyMember({
      userId: 'u1',
      lastLoginAt: null,
      staleTrainingDetectedAt: null,
      lastTrainingActivityAt: daysAgo(4),
      allCoursesComplete: false,
      earliestCertEarnedAt: null,
      jobApplicationCount: 0,
    });
    expect(neverLoggedIn.reasons).toContain('4 days since last Coursera activity');
  });
});
