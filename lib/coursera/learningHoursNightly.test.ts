import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executeRaw: vi.fn(),
  listPrograms: vi.fn(),
  getCourseGradebookReports: vi.fn(),
  resolveUserIdsByCourseraEmails: vi.fn(),
  getDefaultOrganizationId: vi.fn(),
}));

vi.mock('@/lib/db/prisma', () => ({ prisma: { $executeRaw: mocks.executeRaw } }));
vi.mock('@/lib/coursera/b4bClient', () => ({
  listPrograms: mocks.listPrograms,
  getCourseGradebookReports: mocks.getCourseGradebookReports,
}));
vi.mock('@/lib/coursera/resolveUserIdByEmail', () => ({
  resolveUserIdsByCourseraEmails: mocks.resolveUserIdsByCourseraEmails,
}));
vi.mock('@/lib/tenant/organization', () => ({ getDefaultOrganizationId: mocks.getDefaultOrganizationId }));

import {
  MAX_PAGES_PER_PROGRAM,
  MAX_PROGRAM_PAGES,
  captureNightlyLearningHours,
} from './learningHoursNightly.server';

const ORG = 'org-1';
const VALUES_PER_ROW = 8;

/** Coursera email -> member. Two emails of one member, one member with one email. */
const MEMBERS: Record<string, string> = {
  'ada@example.com': 'user-1',
  'ada.alt@example.com': 'user-1',
  'bo@example.com': 'user-2',
};

type Row = { email: string; courseId: string; totalLearningHours: number };
const row = (email: string, courseId: string, totalLearningHours: number): Row => ({ email, courseId, totalLearningHours });

function page(elements: Row[], next?: number) {
  return { elements, paging: next === undefined ? {} : { next } };
}

function writtenRows() {
  return (mocks.executeRaw.mock.calls as Array<[{ values: unknown[] }]>).flatMap(([statement]) => {
    const out = [];
    for (let i = 0; i < statement.values.length; i += VALUES_PER_ROW) {
      const [organizationId, userId, courseId, , hours] = statement.values.slice(i, i + VALUES_PER_ROW);
      out.push({ organizationId, userId, courseId, hours });
    }
    return out;
  });
}

let logSpies: Array<ReturnType<typeof vi.spyOn>>;

function allLogged(): string {
  return logSpies
    .flatMap((spy) => spy.mock.calls)
    .map((args) => args.map((a: unknown) => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    .join('\n');
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.getDefaultOrganizationId.mockResolvedValue(ORG);
  mocks.executeRaw.mockImplementation(async (statement: { values: unknown[] }) => statement.values.length / VALUES_PER_ROW);
  mocks.resolveUserIdsByCourseraEmails.mockImplementation(async (emails: string[]) => {
    const found = new Map<string, string>();
    for (const email of emails) if (MEMBERS[email]) found.set(email, MEMBERS[email]);
    return found;
  });
  mocks.listPrograms.mockResolvedValue(page([{ id: 'p1' } as never]) as never);
  logSpies = [
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'info').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
  ];
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('captureNightlyLearningHours', () => {
  it('counts learners who match no member and does not write them; no email in the result or SQL values', async () => {
    mocks.getCourseGradebookReports.mockResolvedValueOnce(
      page([
        row('ada@example.com', 'c1', 2),
        row('ghost@example.com', 'c1', 9),
        row('ghost@example.com', 'c2', 9),
        row('stranger@example.com', 'c1', 1),
      ]),
    );
    const result = await captureNightlyLearningHours({ budgetMs: 60_000 });

    expect(result).toMatchObject({
      programs: 1,
      programErrors: 0,
      rowsScanned: 4,
      snapshotsWritten: 1,
      unmatchedLearners: 2,
      programsTruncated: 0,
      programListTruncated: false,
      stoppedForTime: false,
    });
    expect(writtenRows()).toEqual([{ organizationId: ORG, userId: 'user-1', courseId: 'c1', hours: '2.00' }]);
    expect(JSON.stringify(result)).not.toContain('@');
    const sqlValues = (mocks.executeRaw.mock.calls as Array<[{ values: unknown[]; text: string }]>).map(([s]) => s);
    expect(JSON.stringify(sqlValues.map((s) => s.values))).not.toContain('@');
    expect(sqlValues.every((s) => !/email/i.test(s.text))).toBe(true);
    expect(allLogged()).not.toContain('@');
  });

  it('returns how many member readings it had to write', async () => {
    mocks.getCourseGradebookReports.mockResolvedValueOnce(
      page([
        row('ada@example.com', 'c1', 2),
        row('ada.alt@example.com', 'c1', 3),
        row('bo@example.com', 'c1', 1),
        row('ghost@example.com', 'c1', 1),
      ]),
    );
    const result = await captureNightlyLearningHours({ budgetMs: 60_000 });
    expect(result.readingsToWrite).toBe(2);
    expect(result.snapshotsWritten).toBe(2);
  });

  it('reports readings to write even when the database wrote none of them', async () => {
    mocks.executeRaw.mockResolvedValue(0);
    mocks.getCourseGradebookReports.mockResolvedValueOnce(page([row('ada@example.com', 'c1', 2)]));
    const result = await captureNightlyLearningHours({ budgetMs: 60_000 });
    expect(result.readingsToWrite).toBe(1);
    expect(result.snapshotsWritten).toBe(0);
  });

  it('dates the whole run from its start, not from after the Coursera reads', async () => {
    // Starts 23:50 CDT on 24 June; the reads take 20 minutes, so the write is after Central midnight.
    let clock = Date.parse('2026-06-25T04:50:00.000Z');
    mocks.getCourseGradebookReports.mockImplementation(async () => {
      clock += 20 * 60_000;
      return page([row('ada@example.com', 'c1', 2)]);
    });
    await captureNightlyLearningHours({ budgetMs: 3_600_000, now: () => clock });
    const [statement] = mocks.executeRaw.mock.calls[0] as [{ values: unknown[] }];
    const [, , , date, , , firstCaptured, lastCaptured] = statement.values;
    expect(date).toBe('2026-06-24');
    expect((firstCaptured as Date).toISOString()).toBe('2026-06-25T04:50:00.000Z');
    expect((lastCaptured as Date).toISOString()).toBe('2026-06-25T04:50:00.000Z');
  });

  it('writes nothing when no learner is a member', async () => {
    mocks.getCourseGradebookReports.mockResolvedValueOnce(page([row('ghost@example.com', 'c1', 5)]));
    const result = await captureNightlyLearningHours({ budgetMs: 60_000 });
    expect(result.snapshotsWritten).toBe(0);
    expect(result.unmatchedLearners).toBe(1);
    expect(mocks.executeRaw).not.toHaveBeenCalled();
  });

  it('keeps the larger total when one member has two Coursera emails for a course', async () => {
    mocks.getCourseGradebookReports.mockResolvedValueOnce(
      page([row('ada@example.com', 'c1', 2), row('ada.alt@example.com', 'c1', 3.5), row('bo@example.com', 'c1', 1)]),
    );
    const result = await captureNightlyLearningHours({ budgetMs: 60_000 });
    expect(result.snapshotsWritten).toBe(2);
    expect(result.unmatchedLearners).toBe(0);
    const rows = writtenRows().sort((a, b) => String(a.userId).localeCompare(String(b.userId)));
    expect(rows.map((r) => `${r.userId}:${r.courseId}:${r.hours}`)).toEqual(['user-1:c1:3.50', 'user-2:c1:1.00']);
  });

  it('reports a program that still has a next page after the page limit, and still writes what it read', async () => {
    mocks.getCourseGradebookReports.mockImplementation(async ({ start }: { start?: number }) =>
      page([row('ada@example.com', 'c1', 1 + (start ?? 0))], (start ?? 0) + 1),
    );
    const result = await captureNightlyLearningHours({ budgetMs: 60_000 });
    expect(mocks.getCourseGradebookReports).toHaveBeenCalledTimes(MAX_PAGES_PER_PROGRAM);
    expect(result.programsTruncated).toBe(1);
    expect(result.stoppedForTime).toBe(false);
    expect(result.rowsScanned).toBe(MAX_PAGES_PER_PROGRAM);
    expect(result.snapshotsWritten).toBe(1);
    // The larger of the readings that were read.
    expect(writtenRows()[0].hours).toBe(`${MAX_PAGES_PER_PROGRAM.toFixed(2)}`);
  });

  it('does not call a program truncated when its last allowed page is also its last page', async () => {
    let calls = 0;
    mocks.getCourseGradebookReports.mockImplementation(async () => {
      calls += 1;
      return page([row('bo@example.com', 'c1', calls)], calls < MAX_PAGES_PER_PROGRAM ? calls : undefined);
    });
    const result = await captureNightlyLearningHours({ budgetMs: 60_000 });
    expect(calls).toBe(MAX_PAGES_PER_PROGRAM);
    expect(result.programsTruncated).toBe(0);
  });

  it('reports a program list that still has a next page after the program page limit', async () => {
    mocks.listPrograms.mockImplementation(async ({ start }: { start?: number }) =>
      page([{ id: `p${start ?? 0}` } as never], (start ?? 0) + 1) as never,
    );
    mocks.getCourseGradebookReports.mockResolvedValue(page([row('bo@example.com', 'c1', 1)]));
    const result = await captureNightlyLearningHours({ budgetMs: 60_000 });
    expect(mocks.listPrograms).toHaveBeenCalledTimes(MAX_PROGRAM_PAGES);
    expect(result.programListTruncated).toBe(true);
    expect(result.programs).toBe(MAX_PROGRAM_PAGES);
    expect(result.snapshotsWritten).toBe(1);
  });

  it('does not call the program list truncated when it ends on the last allowed page', async () => {
    mocks.listPrograms.mockImplementation(async ({ start }: { start?: number }) => {
      const n = start ?? 0;
      return page([{ id: `p${n}` } as never], n + 1 < MAX_PROGRAM_PAGES ? n + 1 : undefined) as never;
    });
    mocks.getCourseGradebookReports.mockResolvedValue(page([]));
    const result = await captureNightlyLearningHours({ budgetMs: 60_000 });
    expect(result.programListTruncated).toBe(false);
  });

  it('stops for time, reports it, and still writes what it read', async () => {
    mocks.listPrograms.mockResolvedValue(page([{ id: 'p1' }, { id: 'p2' }] as never[]) as never);
    mocks.getCourseGradebookReports.mockResolvedValue(page([row('ada@example.com', 'c1', 2)], 1));
    let clock = 0;
    // First check passes; every later one is past the 1 000 ms budget.
    const now = () => {
      const value = clock;
      clock += 600;
      return value;
    };
    const result = await captureNightlyLearningHours({ budgetMs: 1_000, now });
    expect(result.stoppedForTime).toBe(true);
    expect(result.programsTruncated).toBe(0);
    expect(mocks.getCourseGradebookReports).toHaveBeenCalledTimes(1);
    expect(result.snapshotsWritten).toBe(1);
  });

  it('keeps the other programs when one program fails, and logs no email', async () => {
    mocks.listPrograms.mockResolvedValue(page([{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }] as never[]) as never);
    mocks.getCourseGradebookReports.mockImplementation(async ({ programId }: { programId: string }) => {
      if (programId === 'p2') throw new Error('upstream 500 for ada@example.com while reading the report');
      return page([row(programId === 'p1' ? 'ada@example.com' : 'bo@example.com', programId, 1.25)]);
    });
    const result = await captureNightlyLearningHours({ budgetMs: 60_000 });
    expect(result.programs).toBe(3);
    expect(result.programErrors).toBe(1);
    expect(result.snapshotsWritten).toBe(2);
    expect(writtenRows().map((r) => r.courseId).sort()).toEqual(['p1', 'p3']);
    const logged = allLogged();
    expect(logged).toContain('p2');
    expect(logged).not.toContain('@');
    expect(JSON.stringify(result)).not.toContain('@');
  });
});
