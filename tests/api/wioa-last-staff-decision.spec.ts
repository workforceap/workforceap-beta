// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/prisma', () => ({ prisma: {} }));
vi.mock('@/lib/audit', () => ({ resolveActorSnapshot: vi.fn() }));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: vi.fn() }));

import { loadLastWioaStaffDecision } from '@/lib/wioa/reviewSnapshot';

function fakeDb(rows: Array<{ decision: string; source?: string; organizationId?: string; userId?: string; createdAt: number }>) {
  const findFirst = vi.fn(async (args: any) => {
    const w = args.where;
    const match = rows
      .filter((r) =>
        r.userId === (w.userId) || r.userId === undefined
          ? (r.organizationId ?? w.organizationId) === w.organizationId &&
            (r.source ?? 'wioa_review') === w.source &&
            w.decision.in.includes(r.decision)
          : false,
      )
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    return match ? { decision: match.decision } : null;
  });
  return { db: { wioaReviewSnapshot: { findFirst } } as any, findFirst };
}

describe('loadLastWioaStaffDecision', () => {
  it('filters by member, organization and the wioa_review source, newest first', async () => {
    const { db, findFirst } = fakeDb([]);
    await loadLastWioaStaffDecision(db, 'user-1', 'org-1');
    const args = findFirst.mock.calls[0]![0];
    expect(args.where).toEqual({
      userId: 'user-1',
      organizationId: 'org-1',
      source: 'wioa_review',
      decision: { in: ['verified', 'not_eligible', 'needs_info'] },
    });
    expect(args.orderBy[0]).toEqual({ createdAt: 'desc' });
  });

  it('returns null when staff never decided', async () => {
    const { db } = fakeDb([{ decision: 'pending', createdAt: 1 }, { decision: 'in_review', createdAt: 2 }]);
    expect(await loadLastWioaStaffDecision(db, 'user-1', 'org-1')).toBeNull();
  });

  it('newer pending or in_review rows do not hide an earlier staff decision', async () => {
    const { db } = fakeDb([
      { decision: 'not_eligible', createdAt: 1 },
      { decision: 'pending', createdAt: 2 },
      { decision: 'in_review', createdAt: 3 },
    ]);
    expect(await loadLastWioaStaffDecision(db, 'user-1', 'org-1')).toBe('not_eligible');
  });

  it('a newer verified decision replaces an earlier not_eligible one', async () => {
    const { db } = fakeDb([
      { decision: 'not_eligible', createdAt: 1 },
      { decision: 'verified', createdAt: 2 },
    ]);
    expect(await loadLastWioaStaffDecision(db, 'user-1', 'org-1')).toBe('verified');
  });

  it('ignores rows from other sources', async () => {
    const { db } = fakeDb([{ decision: 'verified', source: 'application_decision', createdAt: 1 }]);
    expect(await loadLastWioaStaffDecision(db, 'user-1', 'org-1')).toBeNull();
  });

  it('propagates a read failure instead of returning null', async () => {
    const db = { wioaReviewSnapshot: { findFirst: vi.fn().mockRejectedValue(new Error('db down')) } } as any;
    await expect(loadLastWioaStaffDecision(db, 'user-1', 'org-1')).rejects.toThrow('db down');
  });
});
