import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { B4BGradebookReport } from '@/lib/coursera/b4bClient';
import { redactedError, safeErrorText } from './redactEmails';

const prismaMock = vi.hoisted(() => ({ $executeRaw: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaMock }));

import {
  recordLearningHoursSnapshots,
  recordMemberLearningHours,
  snapshotInputsFromGradebook,
  type LearningHoursSnapshotInput,
} from './learningHoursSnapshot.server';

const ORG = 'org-1';
const VALUES_PER_ROW = 8; // org, user, course, date, hours, source, captured, captured

type SqlLike = { sql: string; text: string; values: unknown[] };

function statements(): SqlLike[] {
  return prismaMock.$executeRaw.mock.calls.map((call) => call[0] as SqlLike);
}

/** The rows the writer put in its VALUES lists, in order. */
function writtenRows() {
  return statements().flatMap((statement) => {
    const rows = [];
    for (let i = 0; i < statement.values.length; i += VALUES_PER_ROW) {
      const [organizationId, userId, courseId, date, hours, source] = statement.values.slice(i, i + VALUES_PER_ROW);
      rows.push({ organizationId, userId, courseId, date, hours, source });
    }
    return rows;
  });
}

function input(overrides: Partial<LearningHoursSnapshotInput> = {}): LearningHoursSnapshotInput {
  return {
    organizationId: ORG,
    userId: 'user-1',
    courseraCourseId: 'course-1',
    learningHours: 1,
    source: 'b4b_gradebook_nightly',
    ...overrides,
  };
}

beforeEach(() => {
  prismaMock.$executeRaw.mockReset();
  prismaMock.$executeRaw.mockImplementation(async (statement: SqlLike) => statement.values.length / VALUES_PER_ROW);
});

describe('snapshotInputsFromGradebook', () => {
  const members: Record<string, string> = {
    'ada@example.com': 'user-1',
    'ada.alt@example.com': 'user-1',
    'bo@example.com': 'user-2',
  };
  const resolve = (email: string) => (members[email] ? { organizationId: ORG, userId: members[email] } : null);

  it('counts learners who match no member once each and does not write them', () => {
    const rows: B4BGradebookReport[] = [
      { email: 'Ghost@Example.com', courseId: 'c1', totalLearningHours: 2 },
      { email: 'ghost@example.com', courseId: 'c2', totalLearningHours: 3 },
      { email: 'nobody@example.com', courseId: 'c1', totalLearningHours: 1 },
      { email: 'bo@example.com', courseId: 'c1', totalLearningHours: 4 },
    ];
    const out = snapshotInputsFromGradebook(rows, resolve, 'b4b_gradebook_nightly');
    expect(out.unmatchedLearners).toBe(2);
    expect(out.inputs).toEqual([
      { organizationId: ORG, userId: 'user-2', courseraCourseId: 'c1', learningHours: 4, source: 'b4b_gradebook_nightly' },
    ]);
    expect(JSON.stringify(out)).not.toContain('@');
  });

  it('uses an email-shaped externalId when the row has no email, and skips rows without identity or hours', () => {
    const out = snapshotInputsFromGradebook(
      [
        { externalId: 'ada@example.com', courseId: 'c1', approxTotalLearningHrs: 1.5 },
        { courseId: 'c1', totalLearningHours: 1 },
        { email: 'bo@example.com', courseId: 'c1' },
      ],
      resolve,
      'b4b_gradebook_user_sync',
    );
    expect(out.inputs).toHaveLength(1);
    expect(out.inputs[0]).toMatchObject({ userId: 'user-1', learningHours: 1.5, source: 'b4b_gradebook_user_sync' });
    expect(out.skippedNoIdentity).toBe(1);
    expect(out.skippedNoHours).toBe(1);
    expect(out.unmatchedLearners).toBe(0);
  });
});

describe('recordLearningHoursSnapshots', () => {
  it('writes nothing for no inputs', async () => {
    expect(await recordLearningHoursSnapshots([])).toBe(0);
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled();
  });

  it('keeps the larger total when two Coursera emails of one member report the same course on one day', async () => {
    const small = input({ learningHours: 2.5 });
    const large = input({ learningHours: 4 });
    for (const order of [[small, large], [large, small]]) {
      prismaMock.$executeRaw.mockClear();
      await recordLearningHoursSnapshots(order, new Date('2026-12-24T18:00:00Z'));
      const rows = writtenRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ userId: 'user-1', courseId: 'course-1', hours: '4.00' });
    }
  });

  it('keeps one row per member and course, and separate rows for different courses or members', async () => {
    await recordLearningHoursSnapshots([
      input({ courseraCourseId: 'a', learningHours: 1 }),
      input({ courseraCourseId: 'b', learningHours: 2 }),
      input({ userId: 'user-2', courseraCourseId: 'a', learningHours: 3 }),
      input({ courseraCourseId: 'a', learningHours: 0.5 }),
    ]);
    const keys = writtenRows().map((row) => `${row.userId}|${row.courseId}|${row.hours}`);
    expect(keys.sort()).toEqual(['user-1|a|1.00', 'user-1|b|2.00', 'user-2|a|3.00']);
  });

  it('uses the Central-time day for the snapshot date', async () => {
    // 03:30 UTC on the 25th is still the evening of the 24th in Chicago.
    await recordLearningHoursSnapshots([input()], new Date('2026-12-25T03:30:00Z'));
    expect(writtenRows()[0].date).toBe('2026-12-24');
  });

  it('has no email column or email value, and only writes for a user of the same organization', async () => {
    await recordLearningHoursSnapshots([input({ learningHours: 2 })]);
    const [statement] = statements();
    expect(statement.text).not.toMatch(/email/i);
    expect(statement.values.some((value) => typeof value === 'string' && value.includes('@'))).toBe(false);
    expect(statement.text).toContain('ON CONFLICT (user_id, coursera_course_id, snapshot_date)');
    expect(statement.text).toMatch(/JOIN users u\s+ON u\.id = v\.user_id\s+AND u\.organization_id = v\.organization_id/);
    expect(statement.text).toContain('u.deleted_at IS NULL');
    expect(statement.text).toMatch(/FOR SHARE OF u\s+ON CONFLICT/);
  });

  it('never lowers a day\'s total on a later reading', async () => {
    await recordLearningHoursSnapshots([input()]);
    expect(statements()[0].text).toContain(
      'learning_hours = GREATEST(coursera_learning_hours_snapshots.learning_hours, EXCLUDED.learning_hours)',
    );
  });

  it('splits large writes into batches of 200 rows', async () => {
    const many = Array.from({ length: 450 }, (_, i) => input({ userId: `user-${i}` }));
    const written = await recordLearningHoursSnapshots(many);
    expect(written).toBe(450);
    expect(statements().map((s) => s.values.length / VALUES_PER_ROW)).toEqual([200, 200, 50]);
  });
});

describe('recordMemberLearningHours (the single-member sync step)', () => {
  const gradebook: B4BGradebookReport[] = [
    { courseId: 'c1', totalLearningHours: 2 },
    { courseId: 'c2', approxTotalLearningHrs: 1.5 },
  ];

  it('writes the readings of one member keyed by the member id', async () => {
    const written = await recordMemberLearningHours({
      gradebookReports: gradebook,
      email: 'Ada@Example.com',
      organizationId: ORG,
      userId: 'user-1',
    });
    expect(written).toBe(2);
    expect(writtenRows().map((r) => `${r.userId}|${r.courseId}|${r.hours}|${r.source}`).sort()).toEqual([
      'user-1|c1|2.00|b4b_gradebook_user_sync',
      'user-1|c2|1.50|b4b_gradebook_user_sync',
    ]);
    expect(statements().every((s) => !s.values.some((v) => typeof v === 'string' && v.includes('@')))).toBe(true);
  });

  it('does not throw when the write fails, and its warning carries no email', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    prismaMock.$executeRaw.mockRejectedValue(new Error('insert failed near ada@example.com'));
    await expect(
      recordMemberLearningHours({ gradebookReports: gradebook, email: 'ada@example.com', organizationId: ORG, userId: 'user-1' }),
    ).resolves.toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('@');
    expect(JSON.stringify(warn.mock.calls)).toContain('user-1');
    warn.mockRestore();
  });

  it('is the only learning-hours write syncUserFromB4B makes, as a bare await of a function that never throws', () => {
    const source = readFileSync(join(__dirname, 'syncUserFromB4B.ts'), 'utf8');
    expect(source).toMatch(/await recordMemberLearningHours\(\{/);
    expect(source).not.toContain('recordLearningHoursSnapshots');
    expect(source).not.toContain('snapshotInputsFromGradebook');
  });
});

describe('redaction', () => {
  it('removes emails from messages and stacks and keeps the error name', () => {
    const original = Object.assign(new TypeError('bad row for Ada.Lovelace+x@Example.co.uk, retry'), {
      stack: 'TypeError: bad row for ada@example.com\n    at f (file.ts:1:1)',
    });
    const safe = redactedError(original);
    expect(safe.name).toBe('TypeError');
    expect(safe.message).toBe('bad row for [email], retry');
    expect(safe.stack).not.toContain('@');
    expect(safeErrorText('plain ada@example.com')).toBe('plain [email]');
  });
});
