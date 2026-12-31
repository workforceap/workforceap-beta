import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  count: vi.fn(),
  withTenantScope: vi.fn(),
  crossTenantOK: vi.fn(),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: { user: { count: mocks.count } },
}));
vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: mocks.withTenantScope,
  crossTenantOK: mocks.crossTenantOK,
}));

import { countAdminAttentionHeadlines } from '@/lib/attention/adminHeadlines';

describe('countAdminAttentionHeadlines', () => {
  beforeEach(() => {
    mocks.count.mockReset();
    mocks.withTenantScope.mockReset();
    mocks.crossTenantOK.mockReset();
    mocks.withTenantScope.mockImplementation(async (_orgId: string, fn: (db: { user: { count: typeof mocks.count } }) => unknown) =>
      fn({ user: { count: mocks.count } }),
    );
    mocks.crossTenantOK.mockImplementation(async (fn: () => unknown) => fn());
  });

  it('counts enrolled members and at-risk members in SQL, not from a roster sample', async () => {
    mocks.count.mockResolvedValueOnce(5003).mockResolvedValueOnce(2000);

    await expect(countAdminAttentionHeadlines({ ok: true, orgId: 'org-1', superAdmin: false }))
      .resolves.toEqual({ enrolled: 5003, atRisk: 2000 });
    expect(mocks.withTenantScope).toHaveBeenCalledWith('org-1', expect.any(Function));
    expect(mocks.count).toHaveBeenCalledTimes(2);
    expect(mocks.count.mock.calls[1][0].where.atRiskAlerts).toEqual({
      some: { status: { in: ['open', 'acknowledged', 'escalated'] } },
    });
  });
});
