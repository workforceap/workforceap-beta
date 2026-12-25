// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/prisma', () => ({ prisma: { $transaction: vi.fn() } }));

import { prisma } from '@/lib/db/prisma';
import {
  commitMissionVerdict,
  recordMissionResult,
  releaseMissionAttempt,
  reserveMissionAttempt,
} from '@/lib/member/skillMissions';

const USER = 'member-1';
const PROGRAM = 'data-analytics-professional-certificate-google';
const VERSION = '2026-approved-v2';
const COURSE = 'data-analytics-course-1';
const KEY = `${PROGRAM}:curriculum:${VERSION}:mission:${COURSE}`;
const ARGS = {
  userId: USER,
  programSlug: PROGRAM,
  curriculumVersion: VERSION,
  courseSlug: COURSE,
  assignedCourseSlug: COURSE,
  maxAttempts: 5,
  sinceHours: 24,
};
const PASS = {
  verdict: 'passed' as const,
  coachingNote: 'Clear evidence.',
  starStory: 'A real STAR story.',
  resumeBullet: 'Delivered a measurable result.',
  skillsUnlocked: ['Analysis'],
};

type EventRow = {
  id: string;
  userId: string;
  entityType: string;
  entityId: string;
  eventName: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
};
type EventWhere = Partial<Pick<EventRow, 'id' | 'userId' | 'entityType' | 'entityId'>> & {
  eventName?: string | { in: string[] };
  createdAt?: { gte?: Date; gt?: Date; lte?: Date };
  metadata?: { path: string[]; equals: string };
};

let rows: EventRow[];
let sequence: number;
let transactionStarts: Date[];
let lockTails: Map<string, Promise<void>>;

function matches(row: EventRow, where: EventWhere): boolean {
  return (where.id === undefined || row.id === where.id)
    && (where.userId === undefined || row.userId === where.userId)
    && (where.entityType === undefined || row.entityType === where.entityType)
    && (where.entityId === undefined || row.entityId === where.entityId)
    && (where.eventName === undefined || (typeof where.eventName === 'string'
      ? row.eventName === where.eventName : where.eventName.in.includes(row.eventName)))
    && (!where.createdAt?.gte || row.createdAt >= where.createdAt.gte)
    && (!where.createdAt?.gt || row.createdAt > where.createdAt.gt)
    && (!where.createdAt?.lte || row.createdAt <= where.createdAt.lte)
    && (!where.metadata || row.metadata[where.metadata.path[0]] === where.metadata.equals);
}

/** Local state fixture: models transaction-scoped serialization, not PostgreSQL
 * lock execution. Every read/write requires the actual helper to acquire its
 * member/mission lock first; a missing lock fails instead of serializing itself.
 */
function transactionFixture() {
  // PostgreSQL's now() default uses transaction start, before lock acquisition.
  const startedAt = transactionStarts.shift() ?? new Date();
  let heldKey: string | null = null;
  let unlock: (() => void) | undefined;
  const checkLock = (scope: Pick<EventWhere, 'userId' | 'entityId'>) => {
    expect(heldKey).toBe(`skill-mission:${scope.userId}:${scope.entityId}`);
  };
  return {
    tx: {
      $executeRaw: async (sql: { values: unknown[] }) => {
        const key = sql.values[0];
        expect(typeof key).toBe('string');
        expect(heldKey).toBeNull();
        const previous = lockTails.get(key as string) ?? Promise.resolve();
        const current = new Promise<void>((resolve) => { unlock = resolve; });
        lockTails.set(key as string, current);
        await previous;
        heldKey = key as string;
        return 0;
      },
      $queryRaw: async () => [{ now: new Date() }],
      memberEvent: {
        update: async ({ where, data }: { where: { id: string }; data: { createdAt: Date } }) => {
          const row = rows.find((candidate) => candidate.id === where.id)!;
          checkLock(row);
          return Object.assign(row, data);
        },
        updateMany: async ({ where, data }: { where: EventWhere; data: Partial<EventRow> }) => {
          checkLock(where);
          const updated = rows.filter((row) => matches(row, where));
          updated.forEach((row) => Object.assign(row, data));
          return { count: updated.length };
        },
        count: async ({ where }: { where: EventWhere }) => {
          checkLock(where);
          return rows.filter((row) => matches(row, where)).length;
        },
        findFirst: async ({ where }: { where: EventWhere }) => {
          checkLock(where);
          return rows.filter((row) => matches(row, where))
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
        },
        create: async ({ data }: { data: Omit<EventRow, 'id' | 'createdAt'> }) => {
          checkLock(data);
          const row = { ...data, id: `event-${++sequence}`, createdAt: startedAt };
          rows.push(row);
          return row;
        },
        deleteMany: async ({ where }: { where: EventWhere }) => {
          checkLock(where);
          const removed = rows.filter((row) => matches(row, where));
          rows = rows.filter((row) => !matches(row, where));
          return { count: removed.length };
        },
      },
    },
    close: () => unlock?.(),
  };
}

function seed(count: number, overrides: Partial<EventRow> = {}) {
  for (let index = 0; index < count; index++) {
    rows.push({
      id: `event-${++sequence}`,
      userId: USER,
      entityType: 'skill_checkpoint',
      entityId: KEY,
      eventName: 'skill_mission_submitted',
      metadata: {},
      createdAt: new Date(),
      ...overrides,
    });
  }
}

async function reserve() {
  const attempt = await reserveMissionAttempt(ARGS);
  expect(attempt.kind).toBe('reserved');
  if (attempt.kind !== 'reserved') throw new Error('Expected available attempt');
  return attempt;
}

function release(submissionId: string, overrides: Partial<Parameters<typeof releaseMissionAttempt>[0]> = {}) {
  return releaseMissionAttempt({ userId: USER, missionKey: KEY, submissionId, ...overrides });
}

function commit(submissionId: string, verdict: 'passed' | 'needs_retry') {
  return commitMissionVerdict({
    ...ARGS,
    submissionId,
    result: { ...PASS, verdict },
    aiToolResultId: verdict === 'passed' ? 'artifact-1' : null,
  });
}

describe('skill mission reservation lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    rows = [];
    sequence = 0;
    transactionStarts = [];
    lockTails = new Map();
    vi.mocked(prisma.$transaction).mockImplementation((async (callback: (tx: unknown) => Promise<unknown>) => {
      const fixture = transactionFixture();
      try { return await callback(fixture.tx); }
      finally { fixture.close(); }
    }) as typeof prisma.$transaction);
  });

  it.each([undefined, '', '   '])('cannot release another submission when an id is missing (%s)', async (id) => {
    seed(4);
    await expect(release(id as string)).rejects.toThrow(/unidentified/);
    expect(rows).toHaveLength(4);
  });

  it('admits one concurrent request into the fifth slot while its evaluation is pending', async () => {
    seed(4);
    const attempts = await Promise.all(Array.from({ length: 5 }, () => reserveMissionAttempt(ARGS)));
    expect(attempts.filter((attempt) => attempt.kind === 'reserved')).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.kind === 'cap_reached')).toHaveLength(4);
    expect(rows).toHaveLength(5);
    expect(await reserveMissionAttempt(ARGS)).toEqual({ kind: 'cap_reached' });
  });

  it.each([-11, 11])('uses the post-lock clock when the insert default is skewed by %i minutes', async (minutes) => {
    seed(4);
    const before = Date.now();
    transactionStarts.push(new Date(before + minutes * 60_000));
    const active = await reserve();
    const row = rows.find((candidate) => candidate.id === active.submissionId)!;
    expect(row.createdAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(row.createdAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await reserveMissionAttempt(ARGS)).toEqual({ kind: 'cap_reached' });
    expect(await commit(active.submissionId, 'passed')).toMatchObject({ kind: 'recorded' });
  });

  it('recovers the fifth slot after a worker dies without releasing it', async () => {
    seed(4);
    const abandoned = await reserve();
    const pending = rows.find((row) => row.id === abandoned.submissionId)!;
    pending.createdAt = new Date(Date.now() - 11 * 60_000);
    const replacement = await reserve();
    expect(replacement.submissionId).not.toBe(abandoned.submissionId);
    expect(await commit(abandoned.submissionId, 'passed')).toEqual({ kind: 'expired' });
    await release(abandoned.submissionId);
    expect(rows.some((row) => row.eventName === 'skill_mission_passed')).toBe(false);
    expect(rows.some((row) => row.id === replacement.submissionId)).toBe(true);
    expect(await reserveMissionAttempt(ARGS)).toEqual({ kind: 'cap_reached' });
  });

  it('rejects an expired worker even before another request reclaims its slot', async () => {
    const pending = await reserve();
    rows[0].createdAt = new Date(Date.now() - 10 * 60_000);
    const saveArtifact = vi.fn();
    expect(await commitMissionVerdict({
      ...ARGS, submissionId: pending.submissionId, result: PASS, aiToolResultId: null, saveArtifact,
    })).toEqual({ kind: 'expired' });
    expect(saveArtifact).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
  });

  it('never refunds a completed grade when commit acknowledgment is lost', async () => {
    seed(4);
    const attempt = await reserve();
    await commit(attempt.submissionId, 'passed');
    await release(attempt.submissionId);
    expect(await commit(attempt.submissionId, 'needs_retry')).toEqual({ kind: 'expired' });
    expect(rows.filter((row) => row.eventName === 'skill_mission_passed')).toHaveLength(1);
    expect(await reserveMissionAttempt(ARGS)).toEqual({ kind: 'cap_reached' });
  });

  it('cannot use unrelated expired leases to refund five legacy submissions', async () => {
    const old = new Date(Date.now() - 23 * 3_600_000);
    seed(5, { createdAt: old });
    seed(1, { createdAt: old, userId: 'other', metadata: { attemptState: 'pending' } });
    seed(1, { createdAt: new Date(Date.now() - 25 * 3_600_000), metadata: { attemptState: 'pending' } });
    await release(rows[0].id);
    expect(await reserveMissionAttempt(ARGS)).toEqual({ kind: 'cap_reached' });
  });

  it('cannot steal an active slot or finalize another member or mission', async () => {
    seed(4);
    const pending = await reserve();
    rows[4].createdAt = new Date(Date.now() - 9 * 60_000);
    for (const override of [{ userId: 'other' }, { courseSlug: 'other' }, { submissionId: undefined }]) {
      expect(await commitMissionVerdict({
        ...ARGS, submissionId: pending.submissionId, result: PASS, aiToolResultId: null, ...override,
      } as Parameters<typeof commitMissionVerdict>[0])).toEqual({ kind: 'expired' });
    }
    expect(await reserveMissionAttempt(ARGS)).toEqual({ kind: 'cap_reached' });
    expect(await commit(pending.submissionId, 'passed')).toMatchObject({ kind: 'recorded' });
  });

  it('releases the failed fifth attempt and permits a retry with a distinct reservation', async () => {
    seed(4);
    const failed = await reserve();
    await release(failed.submissionId);
    const retry = await reserve();
    expect(retry.submissionId).not.toBe(failed.submissionId);
    expect(rows.map((row) => row.id)).not.toContain(failed.submissionId);
    expect(rows).toHaveLength(5);
    expect(await reserveMissionAttempt(ARGS)).toEqual({ kind: 'cap_reached' });
  });

  it('repeated concurrent cleanup cannot release the replacement request', async () => {
    seed(4);
    const failed = await reserve();
    await release(failed.submissionId);
    const replacement = await reserve();
    await Promise.all([release(failed.submissionId), release(failed.submissionId)]);
    expect(rows).toHaveLength(5);
    expect(rows.find((row) => row.id === replacement.submissionId)).toBeDefined();
    expect(await reserveMissionAttempt(ARGS)).toEqual({ kind: 'cap_reached' });
  });

  it.each([
    ['another member', { userId: 'another-member' }],
    ['another mission', { missionKey: `${KEY}-another` }],
    ['another reservation', { submissionId: 'missing-event' }],
  ])('does not release a reservation using %s', async (_description, overrides) => {
    const pending = await reserve();
    await release(pending.submissionId, overrides);
    expect(rows.map((row) => row.id)).toEqual([pending.submissionId]);
  });

  it('never deletes a verdict or an event of another entity type', async () => {
    seed(1, { eventName: 'skill_mission_passed', metadata: PASS });
    seed(1, { entityType: 'another_entity' });
    const ids = rows.map((row) => row.id);
    await Promise.all(ids.map((id) => release(id)));
    expect(rows.map((row) => row.id)).toEqual(ids);
  });

  it.each(['passed', 'needs_retry'] as const)('counts all five completed %s evaluations', async (verdict) => {
    for (let index = 0; index < 5; index++) {
      const attempt = await reserve();
      await commit(attempt.submissionId, verdict);
    }
    expect(rows.filter((row) => row.eventName === 'skill_mission_submitted')).toHaveLength(5);
    for (const row of rows) row.createdAt = new Date(Date.now() - 23 * 3_600_000);
    expect(await reserveMissionAttempt(ARGS)).toEqual({ kind: 'cap_reached' });
    if (verdict === 'passed') {
      expect(rows.filter((row) => row.eventName === 'skill_mission_passed')).toHaveLength(1);
    }
  });

  it.each([0, 20])('keeps a pass visible when its transaction started %i ms before the preceding retry', async (lead) => {
    const first = await reserve();
    const second = await reserve();
    const practice = await reserve();
    const saveArtifact = vi.fn(async () => 'winner');
    const pass = (submissionId: string) => commitMissionVerdict({
      ...ARGS, submissionId, result: PASS, aiToolResultId: null, saveArtifact,
    });

    // The retry acquired the lock first even though the passing transaction
    // had already opened. Both may also have opened in the same millisecond.
    const retryStart = Date.now();
    transactionStarts.push(new Date(retryStart), new Date(retryStart - lead));
    await commit(first.submissionId, 'needs_retry');
    expect(await pass(second.submissionId)).toMatchObject({ kind: 'recorded' });
    const next = await pass(practice.submissionId);
    expect(saveArtifact).toHaveBeenCalledTimes(1);
    expect(next).toMatchObject({ kind: 'already_passed', aiToolResultId: 'winner' });
    expect(rows.filter((row) => row.eventName === 'skill_mission_passed')).toHaveLength(1);
    expect((await reserve()).alreadyPassed).toBe(true);
  });

  it('orders explicit admin retries and restored passes after the previous verdict even if their transactions started earlier', async () => {
    const pending = await reserve();
    const start = Date.now();
    transactionStarts.push(new Date(start), new Date(start - 10));
    await commit(pending.submissionId, 'passed');
    await recordMissionResult({ ...ARGS, result: { ...PASS, verdict: 'needs_retry' }, aiToolResultId: null });
    expect((await reserve()).alreadyPassed).toBe(false);
    transactionStarts.push(new Date(start - 20));
    await recordMissionResult({ ...ARGS, result: PASS, aiToolResultId: null });
    expect((await reserve()).alreadyPassed).toBe(true);
    expect(rows.filter((row) => row.eventName !== 'skill_mission_submitted').map((row) => row.eventName))
      .toEqual(['skill_mission_passed', 'skill_mission_needs_retry', 'skill_mission_passed']);
  });

  it('counts practice after a pass and preserves the single stored pass over non-passing practice', async () => {
    await commit((await reserve()).submissionId, 'passed');
    const originalPass = rows.find((row) => row.eventName === 'skill_mission_passed');
    for (let index = 0; index < 4; index++) {
      const practice = await reserve();
      expect(practice.alreadyPassed).toBe(true);
      expect(await commit(practice.submissionId, 'needs_retry')).toMatchObject({ kind: 'already_passed', aiToolResultId: 'artifact-1' });
    }
    for (const row of rows) row.createdAt = new Date(Date.now() - 23 * 3_600_000);
    expect(rows.filter((row) => row.eventName === 'skill_mission_passed')).toEqual([originalPass]);
    expect(rows.filter((row) => row.eventName === 'skill_mission_needs_retry')).toHaveLength(0);
    expect(await reserveMissionAttempt(ARGS)).toEqual({ kind: 'cap_reached' });
  });

  it('counts only this member and mission in the trailing 24 hour window', async () => {
    seed(5, { userId: 'another-member' });
    seed(5, { entityId: `${KEY}-another` });
    seed(5, { createdAt: new Date(Date.now() - 25 * 3_600_000) });
    const available = await reserve();
    expect(rows.find((row) => row.id === available.submissionId)?.entityId).toBe(KEY);
  });
});
