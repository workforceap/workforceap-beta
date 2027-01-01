// @vitest-environment node
/**
 * recordMemberLearningHours leftover identity (#3067). The single-member
 * sync currently still stamps every gradebook row with the syncing
 * member's email, so a row that named another learner is written for
 * this member (pinned leftover). Warnings currently still omit the email
 * (pinned). Nightly unmatched-not-written stays in learningHoursNightly.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({ $executeRaw: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaMock }));

import { recordMemberLearningHours } from '@/lib/coursera/learningHoursSnapshot.server';

const ORG = 'org-1';
const USER_ID = 'user-1';
const VALUES_PER_ROW = 8;

function writtenRows() {
  return (prismaMock.$executeRaw.mock.calls as Array<[{ values: unknown[] }]>).flatMap(([statement]) => {
    const out = [];
    for (let i = 0; i < statement.values.length; i += VALUES_PER_ROW) {
      const [, userId, courseId, , hours] = statement.values.slice(i, i + VALUES_PER_ROW);
      out.push({ userId, courseId, hours });
    }
    return out;
  });
}

describe('recordMemberLearningHours leftover identity', () => {
  beforeEach(() => {
    prismaMock.$executeRaw.mockReset();
    prismaMock.$executeRaw.mockImplementation(async (statement: { values: unknown[] }) =>
      statement.values.length / VALUES_PER_ROW,
    );
  });

  it('currently still writes another learner\'s hours onto the syncing member', async () => {
    const written = await recordMemberLearningHours({
      gradebookReports: [
        { email: 'other@example.test', courseId: 'c1', totalLearningHours: 9 },
        { email: 'ada@example.com', courseId: 'c2', totalLearningHours: 1 },
      ],
      email: 'ada@example.com',
      organizationId: ORG,
      userId: USER_ID,
    });
    expect(written).toBe(2);
    expect(writtenRows()).toEqual([
      { userId: USER_ID, courseId: 'c1', hours: '9.00' },
      { userId: USER_ID, courseId: 'c2', hours: '1.00' },
    ]);
    const sqlValues = prismaMock.$executeRaw.mock.calls.map(([s]) => (s as { values: unknown[] }).values);
    expect(JSON.stringify(sqlValues)).not.toContain('@');
  });

  it('currently still omits the email from a failed-write warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    prismaMock.$executeRaw.mockRejectedValue(new Error('insert failed near ada@example.com'));
    await expect(
      recordMemberLearningHours({
        gradebookReports: [{ courseId: 'c1', totalLearningHours: 2 }],
        email: 'ada@example.com',
        organizationId: ORG,
        userId: USER_ID,
      }),
    ).resolves.toBe(0);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('@');
    expect(JSON.stringify(warn.mock.calls)).toContain(USER_ID);
    warn.mockRestore();
  });
});
