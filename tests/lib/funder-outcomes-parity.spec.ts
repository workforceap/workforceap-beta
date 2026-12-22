import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';

const mockDb = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  user: { count: vi.fn(), findMany: vi.fn(), groupBy: vi.fn(async () => []) },
  courseEnrollment: { groupBy: vi.fn(async () => []) },
  placementRecord: {
    count: vi.fn(),
    aggregate: vi.fn(async () => ({ _avg: { salaryOffered: 62000 }, _sum: { salaryOffered: 62000 }, _count: { salaryOffered: 1 } })),
    groupBy: vi.fn(async () => []),
    findMany: vi.fn(async () => []),
  },
  profile: { groupBy: vi.fn(async () => []) },
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: mockDb,
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn(async (_orgId: string, fn: (db: unknown) => Promise<unknown>) => fn(mockDb)),
  crossTenantOK: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import { prisma } from '@/lib/db/prisma';
import {
  aggregateFunderOutcomes,
  computeWageGainSummary,
  countValidatedCompletersForPeriod,
  funderMemberWhere,
  programCompletionOccurredAt,
  verifiedPlacementWhere,
  VERIFIED_CERT_STATUS,
  type FunderMemberFixture,
} from '@/lib/reporting/funderOutcomes';
import { wioaReportHtml } from '@/emails/wioa-report';
import {
  getValidatedProgramCompletionSpec,
  VALIDATED_PROGRAM_COMPLETION_SPECS,
} from '@/lib/reporting/programCompletion';
import { LEGACY_CURRICULUM_VERSION } from '@/lib/content/programCurriculumManifest';
import { generateWioaReport } from '@/lib/cron/wioa-report';
import { getFunderProgramSummaryRows } from '@/lib/admin/funderProgramMetrics';
import { getBoardOutcomes } from '@/lib/admin/boardOutcomes';

const SPEC =
  VALIDATED_PROGRAM_COMPLETION_SPECS.find(
    (s) => s.curriculumVersion === LEGACY_CURRICULUM_VERSION && s.totalCourses >= 2,
  ) ?? getValidatedProgramCompletionSpec(VALIDATED_PROGRAM_COMPLETION_SPECS[0].canonicalSlug, VALIDATED_PROGRAM_COMPLETION_SPECS[0].curriculumVersion)!;
const PROGRAM_SLUG = SPEC.canonicalSlug;
const TOTAL_COURSES = SPEC.totalCourses;

const PERIOD_START = new Date('2026-10-01T00:00:00.000Z');
const PERIOD_END = new Date('2026-10-31T23:59:59.999Z');

const FIXTURE_MEMBERS: FunderMemberFixture[] = [
  {
    // Fully completed, approved cert, verified placement, retained 180d, wage gain
    id: 'm-1',
    programSlug: PROGRAM_SLUG,
    curriculumVersion: LEGACY_CURRICULUM_VERSION,
    memberProgramProgress: [{ programSlug: PROGRAM_SLUG, coursesCompleted: TOTAL_COURSES }],
    certifications: [{ status: VERIFIED_CERT_STATUS }],
    placementRecord: {
      startDateVerified: true,
      programSlug: PROGRAM_SLUG,
      salaryOffered: 52000,
      wageAtFollowUp: 58000,
      preTrainingWage: 36000,
      retentionStatus: 'retained_180d',
      retentionDecision: 'retained',
      placedAt: new Date('2026-10-15T12:00:00.000Z'),
    },
  },
  {
    // Only 1 course done (NOT a completer), pending cert (NOT verified), unverified employer hire (NOT placed)
    id: 'm-2',
    programSlug: PROGRAM_SLUG,
    curriculumVersion: LEGACY_CURRICULUM_VERSION,
    memberProgramProgress: [{ programSlug: PROGRAM_SLUG, coursesCompleted: 1 }],
    certifications: [{ status: 'pending' }],
    placementRecord: {
      startDateVerified: false,
      programSlug: PROGRAM_SLUG,
      salaryOffered: 90000,
      retentionStatus: 'retained_90d',
      placedAt: new Date('2026-10-20T12:00:00.000Z'),
    },
  },
  {
    // Enrolled, no progress, no cert, no placement
    id: 'm-3',
    programSlug: PROGRAM_SLUG,
    curriculumVersion: LEGACY_CURRICULUM_VERSION,
    memberProgramProgress: [],
    certifications: [],
    placementRecord: null,
  },
];

describe('Funder outcome single source of truth & parity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('computes identical enrolled, completed, certified, placed, retention, and wage gain', () => {
    const summary = aggregateFunderOutcomes(FIXTURE_MEMBERS, {
      start: PERIOD_START,
      end: PERIOD_END,
    });

    expect(summary.enrolled).toBe(3);
    expect(summary.completed).toBe(1);
    expect(summary.certified).toBe(1);
    expect(summary.placed).toBe(1);
    expect(summary.retention90d).toEqual({
      retained: 1,
      notRetainedOrSeparated: 0,
      pendingDecision: 0,
      total: 1,
    });
    expect(summary.retention180d).toEqual({
      retained: 1,
      notRetainedOrSeparated: 0,
      pendingDecision: 0,
      total: 1,
    });
    expect(summary.wage).toEqual({
      placedCountWithWage: 1,
      avgPlacementWage: 52000,
      followUpCountWithWage: 1,
      avgFollowUpWage: 58000,
      avgWageGainAtFollowUp: 6000,
      wageGainSampleCount: 1,
      avgPreToPostWageGain: 16000,
      preToPostSampleCount: 1,
    });
    expect(summary.programs).toHaveLength(1);
    expect(summary.programs[0]).toMatchObject({
      programSlug: PROGRAM_SLUG,
      enrolled: 3,
      completed: 1,
      certified: 1,
      placed: 1,
    });
  });

  it('enforces MEMBER_ONLY_WHERE + startDateVerified across WIOA report, funder summary, and board outcomes', async () => {
    const sharedUsers = FIXTURE_MEMBERS.map((m) => ({
      id: m.id,
      enrolledProgram: m.programSlug,
      courseEnrollments: [
        {
          programSlug: m.programSlug,
          curriculumVersion: m.curriculumVersion,
          isPrimary: true,
          enrolledAt: new Date('2026-10-02T00:00:00.000Z'),
        },
      ],
      memberProgramProgress: m.memberProgramProgress,
      courseProgress: Array.from({ length: m.memberProgramProgress[0]?.coursesCompleted ?? 0 }, (_, i) => ({
        programSlug: PROGRAM_SLUG,
        courseSlug: `course-${i}`,
        completedAt: new Date(PERIOD_START.getTime() + i * 3600_000),
      })),
      placementRecord: m.placementRecord
        ? { id: `pr-${m.id}`, startDateVerified: m.placementRecord.startDateVerified }
        : null,
    }));

    vi.mocked(prisma.user.findMany).mockResolvedValue(sharedUsers as never);
    vi.mocked(prisma.user.count).mockResolvedValue(3);
    vi.mocked(prisma.placementRecord.count).mockResolvedValue(1);
    vi.mocked(prisma.placementRecord.aggregate).mockResolvedValue({
      _avg: { salaryOffered: 52000 },
      _sum: { salaryOffered: 52000 },
      _count: { salaryOffered: 1 },
    } as never);
    vi.mocked(prisma.courseEnrollment.groupBy).mockResolvedValue([
      { programSlug: PROGRAM_SLUG, _count: { programSlug: 3, _all: 3 } },
    ] as never);
    vi.mocked(prisma.placementRecord.groupBy).mockResolvedValue([
      { programSlug: PROGRAM_SLUG, _count: { programSlug: 1, _all: 1 }, _avg: { salaryOffered: 52000 } },
    ] as never);
    vi.mocked(prisma.$queryRaw).mockImplementation((async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = Prisma.sql(strings, ...values).sql;
      if (sql.includes('SELECT u.id FROM users u')) {
        return FIXTURE_MEMBERS.map((m) => ({ id: m.id }));
      }
      if (sql.includes('FROM member_events')) return [{ user_id: 'm-1' }];
      if (sql.includes('FROM at_risk_alerts')) return [];
      if (sql.includes('PERCENTILE_CONT(0.5)')) return [{ median: 52000 }];
      if (sql.includes('AVG(EXTRACT(EPOCH')) return [{ avg_weeks: 6 }];
      if (sql.includes('COUNT(DISTINCT u.id)::bigint AS count')) {
        return [{ program_slug: PROGRAM_SLUG, count: BigInt(1) }];
      }
      if (sql.includes('FILTER (WHERE certified)')) {
        return [{ certified: BigInt(1), in_training: BigInt(1) }];
      }
      return [];
    }) as never);

    const [wioa, funder, board] = await Promise.all([
      generateWioaReport({ start: PERIOD_START, end: PERIOD_END }, { organizationId: 'org-1' }),
      getFunderProgramSummaryRows('org-1'),
      getBoardOutcomes('all-time', 'org-1'),
    ]);

    // Parity across all 3 reporting consumers on enrolled, completed, placed.
    expect(wioa.totalActiveMembers).toBe(3);
    expect(funder.rows[0]?.totalEnrolled).toBe(3);
    expect(board.totals.membersServed).toBe(3);

    expect(wioa.totalCompleters).toBe(1);
    expect(funder.rows[0]?.completed).toBe(1);
    expect(board.totals.membersCertified).toBe(1);

    expect(wioa.totalPlacements).toBe(1);
    expect(funder.rows[0]?.placed).toBe(1);
    expect(board.totals.membersPlaced).toBe(1);

    // Every verified-placement filter includes startDateVerified: true
    expect(verifiedPlacementWhere({ organizationId: 'org-1' })).toMatchObject({
      startDateVerified: true,
    });
    expect(funderMemberWhere('org-1')).toMatchObject({
      deletedAt: null,
      organizationId: 'org-1',
    });

    // Board raw SQL median & weeks queries enforce start_date_verified = true
    const rawSqls = vi.mocked(prisma.$queryRaw).mock.calls.map((c) => {
      const [s, ...v] = c as [TemplateStringsArray, ...unknown[]];
      return Prisma.sql(s, ...v).sql;
    });
    const medianSql = rawSqls.find((s) => s.includes('PERCENTILE_CONT(0.5)'));
    const weeksSql = rawSqls.find((s) => s.includes('AVG(EXTRACT(EPOCH'));
    expect(medianSql).toContain('pr.start_date_verified = true');
    expect(weeksSql).toContain('pr.start_date_verified = true');
  });

  it('dates program completion from the Nth course completedAt, not rollup lastUpdatedAt', () => {
    const spec = {
      canonicalSlug: PROGRAM_SLUG,
      totalCourses: 3,
      storageValues: [PROGRAM_SLUG],
    };
    const january = new Date('2026-01-10T00:00:00.000Z');
    const february = new Date('2026-02-10T00:00:00.000Z');
    const march = new Date('2026-03-10T00:00:00.000Z');
    expect(
      programCompletionOccurredAt(spec, [
        { programSlug: PROGRAM_SLUG, courseSlug: 'a', completedAt: january },
        { programSlug: PROGRAM_SLUG, courseSlug: 'b', completedAt: february },
        { programSlug: PROGRAM_SLUG, courseSlug: 'c', completedAt: march },
      ]),
    ).toEqual(march);
    expect(
      programCompletionOccurredAt(spec, [
        { programSlug: PROGRAM_SLUG, courseSlug: 'a', completedAt: january },
        { programSlug: PROGRAM_SLUG, courseSlug: 'b', completedAt: february },
      ]),
    ).toBeNull();
  });

  it('counts a course stored under two program slugs once, at its earliest date', () => {
    const spec = {
      canonicalSlug: PROGRAM_SLUG,
      totalCourses: 3,
      storageValues: [PROGRAM_SLUG, 'legacy-program-slug'],
    };
    const on = (month: number) => new Date(Date.UTC(2026, month, 10));
    const rows = [
      { programSlug: PROGRAM_SLUG, courseSlug: 'a', completedAt: on(1) },
      { programSlug: 'legacy-program-slug', courseSlug: 'a', completedAt: on(0) },
      { programSlug: PROGRAM_SLUG, courseSlug: 'b', completedAt: on(2) },
    ];
    expect(programCompletionOccurredAt(spec, rows)).toBeNull();
    expect(
      programCompletionOccurredAt(spec, [
        ...rows,
        { programSlug: PROGRAM_SLUG, courseSlug: 'c', completedAt: on(5) },
      ]),
    ).toEqual(on(5));
  });

  it('reports finishers with an undated course instead of dropping them silently', async () => {
    const finisher = (id: string, undatedCourse: boolean) => ({
      id,
      enrolledProgram: PROGRAM_SLUG,
      courseEnrollments: [],
      memberProgramProgress: [{ programSlug: PROGRAM_SLUG, coursesCompleted: TOTAL_COURSES }],
      courseProgress: Array.from({ length: TOTAL_COURSES }, (_, i) => ({
        programSlug: PROGRAM_SLUG,
        courseSlug: `course-${i}`,
        completedAt: undatedCourse && i === 0 ? null : new Date(PERIOD_START.getTime() + i * 3600_000),
      })),
    });
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      finisher('dated', false),
      finisher('undated', true),
      {
        ...finisher('still-training', true),
        memberProgramProgress: [{ programSlug: PROGRAM_SLUG, coursesCompleted: TOTAL_COURSES - 1 }],
      },
    ] as never);

    const counted = await countValidatedCompletersForPeriod({
      organizationId: 'org-1',
      start: PERIOD_START,
      end: PERIOD_END,
    });
    expect(counted.totalCompleters).toBe(1);
    expect(counted.undatedCompleters).toBe(1);

    const allTime = await countValidatedCompletersForPeriod({ organizationId: 'org-1' });
    expect(allTime.totalCompleters).toBe(2);
    expect(allTime.undatedCompleters).toBe(0);
  });

  it('tells the report reader about undated finishers only when there are some', () => {
    const html = (undatedCompleters: number) => wioaReportHtml({
      periodLabel: 'December 2026',
      totalActiveMembers: 4,
      totalCompleters: 2,
      undatedCompleters,
      totalPlacements: 1,
      overallAvgWage: null,
      programs: [],
    });
    expect(html(0)).not.toContain('Not in this total');
    expect(html(1)).toContain('1 member has finished a program');
    expect(html(3)).toContain('3 members have finished a program');
  });

  it('does not recount a historical completer when only the rollup was refreshed this month', async () => {
    const completedLastMonth = Array.from({ length: TOTAL_COURSES }, (_, i) => ({
      programSlug: PROGRAM_SLUG,
      courseSlug: `course-${i}`,
      completedAt: new Date(Date.UTC(2026, 8, 1, 12, i, 0)),
    }));
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      {
        id: 'historical-completer',
        enrolledProgram: PROGRAM_SLUG,
        courseEnrollments: [
          {
            programSlug: PROGRAM_SLUG,
            curriculumVersion: LEGACY_CURRICULUM_VERSION,
            isPrimary: true,
            enrolledAt: new Date('2026-08-01T00:00:00.000Z'),
          },
        ],
        memberProgramProgress: [{ programSlug: PROGRAM_SLUG, coursesCompleted: TOTAL_COURSES }],
        courseProgress: completedLastMonth,
      },
    ] as never);

    const recounted = await countValidatedCompletersForPeriod({
      organizationId: 'org-1',
      start: PERIOD_START,
      end: PERIOD_END,
    });
    expect(recounted.totalCompleters).toBe(0);
    expect(recounted.undatedCompleters).toBe(0);
    expect(JSON.stringify(vi.mocked(prisma.user.findMany).mock.calls[0]?.[0])).not.toContain('lastUpdatedAt');
  });

  it('counts a legacy enrolledProgram completer who finished the required courses in the period', async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      {
        id: 'legacy-completer',
        enrolledProgram: PROGRAM_SLUG,
        courseEnrollments: [],
        memberProgramProgress: [{ programSlug: PROGRAM_SLUG, coursesCompleted: TOTAL_COURSES }],
        courseProgress: Array.from({ length: TOTAL_COURSES }, (_, i) => ({
          programSlug: PROGRAM_SLUG,
          courseSlug: `course-${i}`,
          completedAt: new Date(PERIOD_START.getTime() + i * 3600_000),
        })),
      },
    ] as never);

    const counted = await countValidatedCompletersForPeriod({
      organizationId: 'org-1',
      start: PERIOD_START,
      end: PERIOD_END,
    });
    expect(counted.totalCompleters).toBe(1);
    expect(counted.byProgram.get(PROGRAM_SLUG)).toBe(1);
  });

  it('ignores non-positive and missing wages when computing wage gains', () => {
    expect(
      computeWageGainSummary([
        { salaryOffered: 50000, wageAtFollowUp: null },
        { salaryOffered: 0, wageAtFollowUp: 60000 },
        { salaryOffered: 40000, wageAtFollowUp: 45000 },
      ]),
    ).toEqual({
      placedCountWithWage: 2,
      avgPlacementWage: 45000,
      followUpCountWithWage: 2,
      avgFollowUpWage: 52500,
      avgWageGainAtFollowUp: 5000,
      wageGainSampleCount: 1,
      avgPreToPostWageGain: null,
      preToPostSampleCount: 0,
    });
  });
});
