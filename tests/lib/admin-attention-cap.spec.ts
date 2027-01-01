import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  loadAttentionFacts: vi.fn(),
  buildAttentionQueue: vi.fn(),
  countAdminAttentionHeadlines: vi.fn(),
}));

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  cache: <T,>(fn: T) => fn,
}));
vi.mock('@/lib/admin/memberOnlyWhere', () => ({ MEMBER_ONLY_WHERE: {} }));
vi.mock('@/lib/tenant/adminPageScope', () => ({
  withAdminPageScope: async (_scope: unknown, fn: (db: unknown) => unknown) => fn({ user: { findMany: mocks.findMany } }),
}));
vi.mock('@/lib/attention/loadFacts', () => ({ loadAttentionFacts: mocks.loadAttentionFacts }));
vi.mock('@/lib/attention/evaluate', () => ({ buildAttentionQueue: mocks.buildAttentionQueue }));
vi.mock('@/lib/attention/adminHeadlines', () => ({ countAdminAttentionHeadlines: mocks.countAdminAttentionHeadlines }));

import { ADMIN_ATTENTION_ROSTER_CAP, getAdminAttention } from '@/lib/attention/admin';

const scope = { ok: true, orgId: 'org-1', superAdmin: false } as Parameters<typeof getAdminAttention>[0];
const roster = (size: number) => Array.from({ length: size }, (_, index) => ({ id: `m-${index}` }));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.loadAttentionFacts.mockResolvedValue([]);
  mocks.buildAttentionQueue.mockImplementation(() => ({ totals: { enrolled: 7, byReason: { risk_alert: 3 } } }));
  mocks.countAdminAttentionHeadlines.mockResolvedValue({ enrolled: 5003, atRisk: 2000 });
});

describe('getAdminAttention headline totals', () => {
  it('keeps the queue totals when the whole roster fits in the sample', async () => {
    mocks.findMany.mockResolvedValue(roster(ADMIN_ATTENTION_ROSTER_CAP - 1));

    const queue = await getAdminAttention(scope);

    expect(queue.totals.enrolled).toBe(7);
    expect(queue.totals.byReason.risk_alert).toBe(3);
    expect(mocks.countAdminAttentionHeadlines).not.toHaveBeenCalled();
  });

  it('recounts over the whole roster when the sample is full', async () => {
    mocks.findMany.mockResolvedValue(roster(ADMIN_ATTENTION_ROSTER_CAP));

    const queue = await getAdminAttention(scope);

    expect(queue.totals.enrolled).toBe(5003);
    expect(queue.totals.byReason.risk_alert).toBe(2000);
    expect(mocks.countAdminAttentionHeadlines).toHaveBeenCalledExactlyOnceWith({ user: { findMany: mocks.findMany } });
  });
});
