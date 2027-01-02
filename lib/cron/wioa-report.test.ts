import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockPrisma = vi.hoisted(() => ({
  user: { count: vi.fn().mockResolvedValue(0), findMany: vi.fn().mockResolvedValue([]) },
  courseProgress: { groupBy: vi.fn().mockResolvedValue([]) },
  placementRecord: {
    count: vi.fn().mockResolvedValue(0),
    aggregate: vi.fn().mockResolvedValue({ _avg: { salaryOffered: null } }),
    groupBy: vi.fn().mockResolvedValue([]),
  },
  courseEnrollment: { groupBy: vi.fn().mockResolvedValue([]) },
}));

vi.mock('@/lib/db/prisma', () => ({ prisma: mockPrisma }));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn(async (_orgId: string, fn: (db: unknown) => Promise<unknown>) => fn(mockPrisma)),
  crossTenantOK: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import { prisma } from '@/lib/db/prisma';
import { MEMBER_ONLY_WHERE } from '@/lib/admin/memberOnlyWhere';
import { wioaReportHtml } from '@/emails/wioa-report';
import {
  generateWioaReport,
  resolveWioaMemberProgramSlug,
  WIOA_UNASSIGNED_PROGRAM_LABEL,
  WIOA_UNASSIGNED_PROGRAM_SLUG,
} from './wioa-report';

const period = { start: new Date('2026-06-01'), end: new Date('2026-06-30') };

/** The `user` filter every query must carry, directly or through its relation. */
function memberWhere(orgId?: string) {
  return { deletedAt: null, ...MEMBER_ONLY_WHERE, ...(orgId ? { organizationId: orgId } : {}) };
}

/** All query families the report runs, as [name, where] pairs. */
function allQueryWheres() {
  const whereOf = (args: unknown) => (args as { where: Record<string, unknown> }).where;
  const userFindManyCalls = vi.mocked(prisma.user.findMany).mock.calls;
  return [
    ['user.findMany#active', whereOf(userFindManyCalls[0][0])],
    ['user.findMany#completers', whereOf(userFindManyCalls[1][0])],
    ['placementRecord.count', whereOf(vi.mocked(prisma.placementRecord.count).mock.calls[0][0])],
    ['placementRecord.aggregate', whereOf(vi.mocked(prisma.placementRecord.aggregate).mock.calls[0][0])],
    ...vi.mocked(prisma.placementRecord.groupBy).mock.calls.map((c: unknown[], i: number) => [`placementRecord.groupBy#${i}`, whereOf(c[0])]),
  ] as Array<[string, Record<string, unknown>]>;
}

describe('generateWioaReport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.count).mockResolvedValue(0);
    vi.mocked(prisma.user.findMany).mockResolvedValue([]);
    vi.mocked(prisma.courseProgress.groupBy).mockResolvedValue([]);
    vi.mocked(prisma.placementRecord.count).mockResolvedValue(0);
    vi.mocked(prisma.placementRecord.aggregate).mockResolvedValue({ _avg: { salaryOffered: null } } as any);
    vi.mocked(prisma.placementRecord.groupBy).mockResolvedValue([]);
    vi.mocked(prisma.courseEnrollment.groupBy).mockResolvedValue([]);
  });

  it('only counts staff-verified placements toward the monthly report', async () => {
    const period = { start: new Date('2026-06-01'), end: new Date('2026-06-30') };
    await generateWioaReport(period);

    expect(prisma.placementRecord.count).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ startDateVerified: true }) }),
    );
    expect(prisma.placementRecord.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ startDateVerified: true }) }),
    );
    for (const call of vi.mocked(prisma.placementRecord.groupBy).mock.calls) {
      expect(call[0]).toMatchObject({ where: expect.objectContaining({ startDateVerified: true }) });
    }
  });

  it('counts members only (no staff or fixture accounts) in every query when no org is given', async () => {
    await generateWioaReport(period);

    const wheres = allQueryWheres();
    expect(wheres).toHaveLength(6);
    const [[, activeUsersWhere], [, completersFindManyWhere], ...relationWheres] = wheres;
    expect(activeUsersWhere).toEqual({ ...memberWhere(), createdAt: { gte: period.start, lte: period.end } });
    expect(completersFindManyWhere).toMatchObject(memberWhere());
    expect(completersFindManyWhere).toMatchObject({
      memberProgramProgress: { some: { coursesCompleted: { gte: expect.any(Number) } } },
    });
    expect(JSON.stringify(completersFindManyWhere)).not.toContain('lastUpdatedAt');
    for (const [name, where] of relationWheres) {
      expect(where.user, name).toEqual(memberWhere());
      expect(where, name).not.toHaveProperty('organizationId');
    }
    expect(prisma.courseEnrollment.groupBy).not.toHaveBeenCalled();
  });

  it('scopes all query families to the given organization', async () => {
    await generateWioaReport(period, { organizationId: 'org-a' });

    const wheres = allQueryWheres();
    expect(wheres).toHaveLength(6);
    const [[, activeUsersWhere], [, completersFindManyWhere], ...relationWheres] = wheres;
    expect(activeUsersWhere).toMatchObject({
      organizationId: 'org-a',
      deletedAt: null,
      ...MEMBER_ONLY_WHERE,
      createdAt: { gte: period.start, lte: period.end },
    });
    expect(completersFindManyWhere).toMatchObject({
      organizationId: 'org-a',
      deletedAt: null,
      ...MEMBER_ONLY_WHERE,
    });
    for (const [name, where] of relationWheres) {
      expect(where.user, name).toEqual(memberWhere('org-a'));
    }
    const activeSelect = (vi.mocked(prisma.user.findMany).mock.calls[0][0] as {
      select: { courseEnrollments: { where?: Record<string, unknown> } };
    }).select;
    expect(activeSelect.courseEnrollments.where).toEqual({ organizationId: 'org-a' });
  });

  it('treats a null organization as platform scope', async () => {
    await generateWioaReport(period, { organizationId: null });
    for (const [name, where] of allQueryWheres().slice(2)) {
      expect(where.user, name).toEqual(memberWhere());
    }
  });

  it('reconciles headline totalActiveMembers with program breakdown when members have no program (Dec 2026 21-vs-19 regression)', async () => {
    const enrolledBatch = [
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `pmp-${i}`,
        enrolledProgram: 'project-management-professional-certificate-microsoft',
        courseEnrollments: [{ programSlug: 'project-management-professional-certificate-microsoft' }],
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `ai-${i}`,
        enrolledProgram: 'ai-practitioner-professional-certificate-aws',
        courseEnrollments: [{ programSlug: 'ai-practitioner-professional-certificate-aws' }],
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        id: `dm-${i}`,
        enrolledProgram: 'digital-marketing-e-commerce-google',
        courseEnrollments: [{ programSlug: 'digital-marketing-e-commerce-google' }],
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        id: `it-cyber-${i}`,
        enrolledProgram: 'it-support-and-entry-level-cyber-security-certificate',
        courseEnrollments: [{ programSlug: 'it-support-and-entry-level-cyber-security-certificate' }],
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        id: `it-ibm-${i}`,
        enrolledProgram: 'it-support-professional-certificate-ibm',
        courseEnrollments: [{ programSlug: 'it-support-professional-certificate-ibm' }],
      })),
      {
        id: 'aplus-0',
        enrolledProgram: 'comptia-a-professional-certificate',
        courseEnrollments: [{ programSlug: 'comptia-a-professional-certificate' }],
      },
      {
        id: 'secplus-0',
        enrolledProgram: 'comptia-security-professional-certificate',
        courseEnrollments: [{ programSlug: 'comptia-security-professional-certificate' }],
      },
      {
        id: 'python-0',
        enrolledProgram: 'it-automation-with-python-google',
        courseEnrollments: [{ programSlug: 'it-automation-with-python-google' }],
      },
      {
        id: 'swdev-0',
        enrolledProgram: 'software-developer-professional-certificate-ibm',
        courseEnrollments: [{ programSlug: 'software-developer-professional-certificate-ibm' }],
      },
      // Two active Dec 2026 signups without a CourseEnrollment or enrolledProgram
      { id: 'unassigned-1', enrolledProgram: null, courseEnrollments: [] },
      { id: 'unassigned-2', enrolledProgram: '   ', courseEnrollments: [] },
    ];

    vi.mocked(prisma.user.findMany)
      .mockResolvedValueOnce(enrolledBatch as never)
      .mockResolvedValueOnce([] as never);

    const report = await generateWioaReport({
      start: new Date('2026-12-01T00:00:00.000Z'),
      end: new Date('2026-12-31T23:59:59.999Z'),
    });

    expect(report.totalActiveMembers).toBe(21);
    const breakdownActiveSum = report.programs.reduce((sum, p) => sum + p.activeMembers, 0);
    expect(breakdownActiveSum).toBe(report.totalActiveMembers);

    const unassignedRow = report.programs.find((p) => p.programSlug === WIOA_UNASSIGNED_PROGRAM_SLUG);
    expect(unassignedRow).toEqual({
      programSlug: WIOA_UNASSIGNED_PROGRAM_SLUG,
      activeMembers: 2,
      completers: 0,
      placements: 0,
      avgWage: null,
    });
    // Unassigned / Other always sorts to the bottom of the breakdown table.
    expect(report.programs[report.programs.length - 1]?.programSlug).toBe(WIOA_UNASSIGNED_PROGRAM_SLUG);

    const html = wioaReportHtml({
      periodLabel: 'December 2026',
      totalActiveMembers: report.totalActiveMembers,
      totalCompleters: report.totalCompleters,
      undatedCompleters: report.undatedCompleters,
      totalPlacements: report.totalPlacements,
      overallAvgWage: report.overallAvgWage,
      programs: report.programs,
    });
    expect(html).toContain(WIOA_UNASSIGNED_PROGRAM_LABEL);
  });

  it('counts multi-enrollment members once under primary slug, canonicalizes aliases, and reconciles null-program placements', async () => {
    vi.mocked(prisma.user.findMany)
      .mockResolvedValueOnce([
        // Multi-enrollment user: primary first, secondary second -> counted ONCE.
        {
          id: 'u-multi',
          enrolledProgram: 'it-automation-with-python-google',
          courseEnrollments: [
            { programSlug: 'ai-practitioner-professional-certificate' }, // retired alias
            { programSlug: 'it-automation-with-python-google' },
          ],
        },
        // Legacy user without CourseEnrollment row
        {
          id: 'u-legacy',
          enrolledProgram: 'ai-practitioner-professional-certificate-aws',
          courseEnrollments: [],
        },
        // Unassigned user
        {
          id: 'u-unassigned',
          enrolledProgram: null,
          courseEnrollments: [],
        },
      ] as never)
      .mockResolvedValueOnce([] as never);

    vi.mocked(prisma.placementRecord.count).mockResolvedValue(2);
    vi.mocked(prisma.placementRecord.aggregate).mockResolvedValue({ _avg: { salaryOffered: 55000 } } as never);
    vi.mocked(prisma.placementRecord.groupBy)
      .mockResolvedValueOnce([
        { programSlug: 'ai-practitioner-professional-certificate-aws', _count: { _all: 1, programSlug: 1 } },
        { programSlug: null, _count: { _all: 1, programSlug: 0 } },
      ] as never)
      .mockResolvedValueOnce([
        { programSlug: 'ai-practitioner-professional-certificate-aws', _avg: { salaryOffered: 60000 } },
        { programSlug: null, _avg: { salaryOffered: 50000 } },
      ] as never);

    const report = await generateWioaReport(period);

    expect(report.totalActiveMembers).toBe(3);
    expect(report.programs.reduce((sum, p) => sum + p.activeMembers, 0)).toBe(report.totalActiveMembers);
    expect(report.totalPlacements).toBe(2);
    expect(report.programs.reduce((sum, p) => sum + p.placements, 0)).toBe(report.totalPlacements);

    expect(report.programs).toEqual([
      {
        programSlug: 'ai-practitioner-professional-certificate-aws',
        activeMembers: 2,
        completers: 0,
        placements: 1,
        avgWage: 60000,
      },
      {
        programSlug: WIOA_UNASSIGNED_PROGRAM_SLUG,
        activeMembers: 1,
        completers: 0,
        placements: 1,
        avgWage: 50000,
      },
    ]);
  });

  it('resolveWioaMemberProgramSlug prioritizes primary enrollment, falls back to legacy enrolledProgram, then unassigned', () => {
    expect(
      resolveWioaMemberProgramSlug({
        enrolledProgram: 'digital-marketing-e-commerce-google',
        courseEnrollments: [{ programSlug: 'ai-practitioner-professional-certificate' }],
      }),
    ).toBe('ai-practitioner-professional-certificate-aws');
    expect(
      resolveWioaMemberProgramSlug({
        enrolledProgram: 'digital-marketing-e-commerce-google',
        courseEnrollments: [],
      }),
    ).toBe('digital-marketing-e-commerce-google');
    expect(
      resolveWioaMemberProgramSlug({
        enrolledProgram: null,
        courseEnrollments: [],
      }),
    ).toBe(WIOA_UNASSIGNED_PROGRAM_SLUG);
  });
});
