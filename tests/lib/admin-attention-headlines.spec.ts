import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ findMany: vi.fn() }));

// Only the database is faked: the real tenant scope wraps it.
vi.mock('@/lib/db/prisma', () => ({ prisma: { user: { findMany: mocks.findMany } } }));

import { countAdminAttentionHeadlines } from '@/lib/attention/adminHeadlines';

type Enrollment = { programSlug: string; curriculumVersion: string; isPrimary: boolean; enrolledAt: Date | null };
type Row = {
  id: string;
  enrolledProgram: string | null;
  courseEnrollments: Enrollment[];
  alerts: string[];
};
type FindManyArgs = {
  where: Record<string, unknown>;
  select: { atRiskAlerts: { where: { status: { in: string[] } } } };
  take: number;
  cursor?: { id: string };
  skip?: number;
};

const enrollment = (programSlug: string, isPrimary: boolean): Enrollment => ({
  programSlug, isPrimary, curriculumVersion: 'v2', enrolledAt: null,
});

const ORG_ADMIN = { ok: true, orgId: 'org-1', superAdmin: false } as Parameters<typeof countAdminAttentionHeadlines>[0];
const SUPER_ADMIN = { ...ORG_ADMIN, superAdmin: true };

/** In-memory roster that pages the way the query asks and applies its alert-status filter. */
function useRoster(rows: Row[]) {
  const sorted = [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
  const calls: FindManyArgs[] = [];
  mocks.findMany.mockImplementation(async (args: FindManyArgs) => {
    calls.push(args);
    const start = args.cursor ? sorted.findIndex((row) => row.id === args.cursor!.id) + (args.skip ?? 0) : 0;
    const statuses = args.select.atRiskAlerts.where.status.in;
    return sorted.slice(start, start + args.take).map((row) => ({
      id: row.id,
      enrolledProgram: row.enrolledProgram,
      courseEnrollments: row.courseEnrollments,
      atRiskAlerts: row.alerts.filter((status) => statuses.includes(status)).slice(0, 1).map((status) => ({ id: status })),
    }));
  });
  return calls;
}

beforeEach(() => {
  mocks.findMany.mockReset();
});

const ROSTER: Row[] = [
  // Enrolled: a primary enrollment.
  { id: 'a-primary', enrolledProgram: null, courseEnrollments: [enrollment('data-analytics', true)], alerts: ['open'] },
  // Enrolled: an unmarked enrollment that is the legacy program under another name.
  { id: 'b-alias', enrolledProgram: 'comptia-a-plus', courseEnrollments: [enrollment('comptia-a-professional-certificate', false)], alerts: ['escalated'] },
  // Enrolled: a legacy program and no enrollment rows.
  { id: 'c-legacy', enrolledProgram: 'data-analytics', courseEnrollments: [], alerts: [] },
  // Not enrolled: enrollment rows exist but none is the active program.
  { id: 'd-mismatch', enrolledProgram: 'data-analytics', courseEnrollments: [enrollment('cybersecurity', false)], alerts: ['open'] },
  // Not enrolled: no program at all. Its alert is not an at-risk student.
  { id: 'e-none', enrolledProgram: null, courseEnrollments: [], alerts: ['open'] },
  // Enrolled, and its only alert is already resolved.
  { id: 'f-resolved', enrolledProgram: null, courseEnrollments: [enrollment('cybersecurity', true)], alerts: ['resolved'] },
];

describe('countAdminAttentionHeadlines', () => {
  it('counts enrolled and at-risk members by the attention model rules', async () => {
    const calls = useRoster(ROSTER);

    await expect(countAdminAttentionHeadlines(ORG_ADMIN)).resolves.toEqual({ enrolled: 4, atRisk: 2 });

    expect(calls).toHaveLength(1);
    expect(calls[0].where).toMatchObject({ deletedAt: null });
    expect(calls[0].select.atRiskAlerts.where.status.in).toEqual(['open', 'acknowledged', 'escalated']);
  });

  it('reads the whole roster, not one page of it', async () => {
    const many: Row[] = Array.from({ length: 2300 }, (_, index) => ({
      id: `z-${String(index).padStart(4, '0')}`,
      enrolledProgram: 'data-analytics',
      courseEnrollments: [],
      alerts: index % 2 === 0 ? ['acknowledged'] : [],
    }));
    const calls = useRoster([...ROSTER, ...many]);

    await expect(countAdminAttentionHeadlines(ORG_ADMIN)).resolves.toEqual({ enrolled: 2304, atRisk: 1152 });

    expect(calls).toHaveLength(3);
    expect(calls[0].cursor).toBeUndefined();
    expect(calls[1]).toMatchObject({ skip: 1, cursor: { id: expect.any(String) } });
    // Every page stays inside the organisation, not only the first.
    for (const call of calls) expect(JSON.stringify(call.where)).toContain('"organizationId":"org-1"');
  });

  it('limits an org admin to their organisation and leaves a super admin unscoped', async () => {
    const orgCalls = useRoster(ROSTER);
    await countAdminAttentionHeadlines(ORG_ADMIN);
    expect(JSON.stringify(orgCalls[0].where)).toContain('"organizationId":"org-1"');

    const allCalls = useRoster(ROSTER);
    await expect(countAdminAttentionHeadlines(SUPER_ADMIN)).resolves.toEqual({ enrolled: 4, atRisk: 2 });
    expect(JSON.stringify(allCalls[0].where)).not.toContain('organizationId');
  });
});
