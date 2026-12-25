import { describe, expect, it, vi, beforeEach } from 'vitest';

const dbState = vi.hoisted(() => ({
  ledger: new Map<string, { userId: string; event: string; entityId: string; points: number }>(),
  memberPoints: new Map<string, { userId: string; totalPoints: number; level: string }>(),
  failUpsert: false,
  txCallCount: 0,
  updateStreakCalls: [] as string[],
}));

const makeTxClient = (
  ledger: typeof dbState.ledger,
  memberPoints: typeof dbState.memberPoints,
) => ({
  pointsTransaction: {
    create: vi.fn(async ({ data }: { data: { userId: string; event: string; entityId: string; points: number } }) => {
      const key = `${data.userId}::${data.event}::${data.entityId}`;
      if (ledger.has(key)) {
        const err = new Error('Unique constraint failed') as Error & { code?: string };
        err.code = 'P2002';
        throw err;
      }
      ledger.set(key, { ...data });
      return data;
    }),
  },
  memberPoints: {
    upsert: vi.fn(
      async ({
        where,
        create,
        update,
      }: {
        where: { userId: string };
        create: { userId: string; totalPoints: number; level: string };
        update: { totalPoints: { increment: number } };
      }) => {
        if (dbState.failUpsert) throw new Error('Simulated memberPoints upsert failure');
        const existing = memberPoints.get(where.userId);
        if (!existing) {
          const row = { ...create };
          memberPoints.set(where.userId, row);
          return row;
        }
        existing.totalPoints += update.totalPoints.increment;
        return { ...existing };
      },
    ),
    update: vi.fn(async ({ where, data }: { where: { userId: string }; data: { level: string } }) => {
      const existing = memberPoints.get(where.userId);
      if (!existing) throw new Error('Missing memberPoints row');
      existing.level = data.level;
      return { ...existing };
    }),
  },
});

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async <T>(fn: (tx: ReturnType<typeof makeTxClient>) => Promise<T>) => {
      dbState.txCallCount += 1;
      const stagedLedger = new Map(dbState.ledger);
      const stagedPoints = new Map(
        Array.from(dbState.memberPoints.entries()).map(([k, v]) => [k, { ...v }]),
      );
      const result = await fn(makeTxClient(stagedLedger, stagedPoints));
      // Commit staged state only if fn resolves cleanly (real DB rollback semantics).
      dbState.ledger = stagedLedger;
      dbState.memberPoints = stagedPoints;
      return result;
    }),
    memberPoints: {
      findUnique: vi.fn(async ({ where }: { where: { userId: string } }) =>
        dbState.memberPoints.get(where.userId) ?? null,
      ),
    },
  },
}));

vi.mock('@/lib/member/streaks', () => ({
  updateStreak: vi.fn(async (userId: string) => {
    dbState.updateStreakCalls.push(userId);
  }),
  getStreak: vi.fn(),
}));

import { awardPoints } from '@/lib/member/points';

describe('awardPoints atomic transaction ledger', () => {
  beforeEach(() => {
    dbState.ledger.clear();
    dbState.memberPoints.clear();
    dbState.failUpsert = false;
    dbState.txCallCount = 0;
    dbState.updateStreakCalls = [];
    vi.clearAllMocks();
  });

  it('commits ledger row, totalPoints increment, and level upgrade atomically', async () => {
    const res = await awardPoints('user-1', 'custom_bonus', 'ent-1', 250);
    expect(res.awarded).toBe(true);
    expect(res.points).toBe(250);
    expect(res.total).toBe(250);
    expect(dbState.txCallCount).toBe(1);
    expect(dbState.ledger.size).toBe(1);
    expect(dbState.memberPoints.get('user-1')?.totalPoints).toBe(250);
    expect(dbState.updateStreakCalls).toEqual(['user-1']);
  });

  it('rolls back pointsTransaction when memberPoints upsert throws', async () => {
    dbState.failUpsert = true;
    await expect(awardPoints('user-1', 'custom_bonus', 'ent-fail', 100)).rejects.toThrow(
      'Simulated memberPoints upsert failure',
    );
    expect(dbState.ledger.size).toBe(0);
    expect(dbState.memberPoints.size).toBe(0);
    expect(dbState.updateStreakCalls).toEqual([]);
  });

  it('returns awarded: false on duplicate (P2002) without double-incrementing', async () => {
    await awardPoints('user-1', 'custom_bonus', 'ent-dup', 100);
    const second = await awardPoints('user-1', 'custom_bonus', 'ent-dup', 100);
    expect(second).toMatchObject({ awarded: false, points: 0, total: 100 });
    expect(dbState.memberPoints.get('user-1')?.totalPoints).toBe(100);
    expect(dbState.updateStreakCalls).toEqual(['user-1']);
  });
});
