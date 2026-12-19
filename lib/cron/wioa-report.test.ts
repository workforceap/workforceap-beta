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
import { generateWioaReport } from './wioa-report';

const period = { start: new Date('2026-06-01'), end: new Date('2026-06-30') };

/** The `user` filter every query must carry, directly or through its relation. */
function memberWhere(orgId?: string) {
  return { deletedAt: null, ...MEMBER_ONLY_WHERE, ...(orgId ? { organizationId: orgId } : {}) };
}

/** All five query families the report runs, as [name, where] pairs. */
function allQueryWheres() {
  const whereOf = (args: unknown) => (args as { where: Record<string, unknown> }).where;
  return [
    ['user.count', whereOf(vi.mocked(prisma.user.count).mock.calls[0][0])],
    ['user.findMany', whereOf(vi.mocked(prisma.user.findMany).mock.calls[0][0])],
    ['placementRecord.count', whereOf(vi.mocked(prisma.placementRecord.count).mock.calls[0][0])],
    ['placementRecord.aggregate', whereOf(vi.mocked(prisma.placementRecord.aggregate).mock.calls[0][0])],
    ...vi.mocked(prisma.placementRecord.groupBy).mock.calls.map((c: unknown[], i: number) => [`placementRecord.groupBy#${i}`, whereOf(c[0])]),
    ['courseEnrollment.groupBy', whereOf(vi.mocked(prisma.courseEnrollment.groupBy).mock.calls[0][0])],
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
    expect(wheres).toHaveLength(7);
    const [[, userCountWhere], [, userFindManyWhere], ...relationWheres] = wheres;
    expect(userCountWhere).toEqual({ ...memberWhere(), createdAt: { gte: period.start, lte: period.end } });
    expect(userFindManyWhere).toMatchObject(memberWhere());
    for (const [name, where] of relationWheres) {
      expect(where.user, name).toEqual(memberWhere());
      expect(where, name).not.toHaveProperty('organizationId');
    }
  });

  it('scopes all six query families to the given organization', async () => {
    await generateWioaReport(period, { organizationId: 'org-a' });

    const wheres = allQueryWheres();
    expect(wheres).toHaveLength(7);
    const [[, userCountWhere], [, userFindManyWhere], ...relationWheres] = wheres;
    expect(userCountWhere).toMatchObject({ organizationId: 'org-a', deletedAt: null, ...MEMBER_ONLY_WHERE });
    expect(userFindManyWhere).toMatchObject({ organizationId: 'org-a', deletedAt: null, ...MEMBER_ONLY_WHERE });
    for (const [name, where] of relationWheres) {
      expect(where.user, name).toEqual(memberWhere('org-a'));
    }
    const enrollmentWhere = vi.mocked(prisma.courseEnrollment.groupBy).mock.calls[0][0] as { where: Record<string, unknown> };
    expect(enrollmentWhere.where).toMatchObject({ organizationId: 'org-a', enrolledAt: { gte: period.start, lte: period.end } });
  });

  it('does not treat rollup lastUpdatedAt as the completer period', async () => {
    await generateWioaReport(period);
    const findManyWhere = (
      vi.mocked(prisma.user.findMany).mock.calls[0][0] as { where: Record<string, unknown> }
    ).where;
    expect(JSON.stringify(findManyWhere)).not.toContain('lastUpdatedAt');
    expect(findManyWhere).toMatchObject({
      courseProgress: {
        some: {
          status: 'COMPLETED',
        },
      },
    });
  });

  it('treats a null organization as platform scope', async () => {
    await generateWioaReport(period, { organizationId: null });
    for (const [name, where] of allQueryWheres().slice(2)) {
      expect(where.user, name).toEqual(memberWhere());
    }
  });
});
