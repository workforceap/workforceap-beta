import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { getCourseModuleMap, requiredItemIds, type CourseraModuleMapCourse } from '@/lib/coursera/moduleMap';
import { evaluateModuleCompletion, type ModuleCompletionDecision } from './moduleCompletion';

type Notice = {
  userId: string;
  programSlug: string;
  courseSlug: string;
  courseraCourseId: string;
  moduleKey: string;
  contentVersion: string;
  claimedAt: Date;
  sentAt: Date | null;
  emailStatus: string | null;
  noticeCreatedAt: Date | null;
  noticeClaimedAt: Date | null;
};

type StatementRow = {
  courseItemId: string;
  organizationId: string;
  actorEmail: string | null;
  actorAccountName: string | null;
  actorHomePage: string | null;
};

type IdentityRow = {
  organizationId: string;
  courseraEmail: string | null;
  actorIdentifier: string | null;
  actorHomePage: string | null;
};

const ORG = 'org-a';
const OTHER_ORG = 'org-b';
const HOME = 'https://coursera.org/accounts';
const OTHER_HOME = 'https://other.example/accounts';

const sends: Array<{ idempotencyKey: string; moduleName: string }> = [];
const notifications: Array<{ type: string; userId: string; data: Record<string, unknown> }> = [];
const notices: Notice[] = [];
const statements: StatementRow[] = [];
const identityRows: IdentityRow[] = [];
let sendResult: { ok: boolean; skipped?: boolean; error?: string } = { ok: true };
let notifyResult: { ok: boolean } = { ok: true };
let notificationsUpdates = true;
let deletedAt: Date | null = null;
let deleteClaimFails = false;
let now = new Date('2026-12-04T15:00:00.000Z');

function reset() {
  sends.length = 0;
  notifications.length = 0;
  notices.length = 0;
  statements.length = 0;
  identityRows.length = 0;
  sendResult = { ok: true };
  notifyResult = { ok: true };
  notificationsUpdates = true;
  deletedAt = null;
  deleteClaimFails = false;
  now = new Date('2026-12-04T15:00:00.000Z');
}

function completeItems(itemIds: readonly string[], overrides: Partial<StatementRow> = {}) {
  for (const courseItemId of itemIds) {
    statements.push({
      courseItemId,
      organizationId: ORG,
      actorEmail: 'ada@example.com',
      actorAccountName: null,
      actorHomePage: null,
      ...overrides,
    });
  }
}

function sameValue(actual: unknown, expected: unknown): boolean {
  if (actual instanceof Date && expected instanceof Date) return actual.getTime() === expected.getTime();
  return actual === expected;
}

function matchesWhere(row: Notice, where: Record<string, unknown>): boolean {
  for (const [key, expected] of Object.entries(where)) {
    if (key === 'AND' && Array.isArray(expected)) {
      if (!expected.every((branch) => matchesWhere(row, branch as Record<string, unknown>))) return false;
      continue;
    }
    if (key === 'OR' && Array.isArray(expected)) {
      if (!expected.some((branch) => matchesWhere(row, branch as Record<string, unknown>))) return false;
      continue;
    }
    const actual = (row as unknown as Record<string, unknown>)[key];
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
      if ('lt' in expected) {
        const lt = (expected as { lt: Date }).lt;
        if (!(actual instanceof Date) || !(actual < lt)) return false;
        continue;
      }
      if ('not' in expected) {
        if (sameValue(actual, (expected as { not: unknown }).not)) return false;
        continue;
      }
      throw new Error(`unsupported where operator on ${key}`);
    }
    if (!sameValue(actual, expected)) return false;
  }
  return true;
}

function applyNoticeData(row: Notice, data: Record<string, unknown>) {
  if ('sentAt' in data && data.sentAt instanceof Date) row.sentAt = data.sentAt;
  if ('emailStatus' in data) row.emailStatus = data.emailStatus as string | null;
  if ('claimedAt' in data && data.claimedAt instanceof Date) row.claimedAt = data.claimedAt;
  if ('noticeCreatedAt' in data) row.noticeCreatedAt = data.noticeCreatedAt as Date | null;
  if ('noticeClaimedAt' in data) row.noticeClaimedAt = data.noticeClaimedAt as Date | null;
  if ('contentVersion' in data && typeof data.contentVersion === 'string') row.contentVersion = data.contentVersion;
}

function statementMatches(row: StatementRow, clause: Record<string, unknown>): boolean {
  if ('actorEmail' in clause) {
    const expected = (clause.actorEmail as { equals: string }).equals;
    return (row.actorEmail ?? '').toLowerCase() === expected.toLowerCase();
  }
  if ('actorAccountName' in clause && 'actorHomePage' in clause) {
    // Exact pair, as lib/xapi/mappings.ts matches it: name equal, homepage equal (null = null).
    return row.actorAccountName === clause.actorAccountName
      && row.actorHomePage === clause.actorHomePage;
  }
  return false;
}

function db() {
  return {
    user: {
      findUnique: async () => ({
        email: 'ada@example.com',
        fullName: 'Ada Lovelace',
        deletedAt,
        notificationsUpdates,
        enrolledProgram: 'google-it-support',
        organizationId: ORG,
        courseEnrollments: [{ programSlug: 'google-it-support', isPrimary: true }],
      }),
    },
    courseraIdentityMapping: {
      findMany: async (args: { where: { userId: string; organizationId: string } }) =>
        identityRows.filter((row) => row.organizationId === args.where.organizationId),
    },
    xapiStatement: {
      findMany: async (args: {
        where: {
          organizationId: string;
          courseItemId: { in: string[] };
          AND: Array<{ OR: Array<Record<string, unknown>> }>;
        };
      }) => {
        const identity = args.where.AND.find((group) =>
          group.OR?.some((clause) => 'actorEmail' in clause || 'actorAccountName' in clause))?.OR ?? [];
        return statements
          .filter((row) =>
            row.organizationId === args.where.organizationId
            && args.where.courseItemId.in.includes(row.courseItemId)
            && identity.some((clause) => statementMatches(row, clause)))
          .map((row) => ({ courseItemId: row.courseItemId }));
      },
    },
    moduleCompletionNotice: {
      createMany: async (args: { data: Omit<Notice, 'sentAt' | 'claimedAt' | 'noticeCreatedAt' | 'noticeClaimedAt'> & { claimedAt?: Date } }) => {
        const exists = notices.some((row) =>
          row.userId === args.data.userId
          && row.programSlug === args.data.programSlug
          && row.courseSlug === args.data.courseSlug
          && row.moduleKey === args.data.moduleKey);
        if (exists) return { count: 0 };
        notices.push({
          ...args.data,
          claimedAt: args.data.claimedAt ?? now,
          sentAt: null,
          emailStatus: args.data.emailStatus ?? null,
          noticeCreatedAt: null,
          noticeClaimedAt: null,
        });
        return { count: 1 };
      },
      updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const row of notices) {
          if (!matchesWhere(row, args.where)) continue;
          applyNoticeData(row, args.data);
          count += 1;
        }
        return { count };
      },
      deleteMany: async (args: { where: Record<string, unknown> }) => {
        if (deleteClaimFails) throw new Error('delete failed');
        const before = notices.length;
        for (let index = notices.length - 1; index >= 0; index -= 1) {
          const row = notices[index];
          if (row && matchesWhere(row, args.where)) notices.splice(index, 1);
        }
        return { count: before - notices.length };
      },
    },
    notification: {
      findFirst: async (args: {
        where: { userId: string; type: string; AND: Array<{ data: { path: string[]; equals: string } }> };
      }) => {
        const hit = notifications.find((row) =>
          row.userId === args.where.userId
          && row.type === args.where.type
          && args.where.AND.every((clause) => row.data[clause.data.path[0]!] === clause.data.equals));
        return hit ? { id: 'notification-1' } : null;
      },
    },
  };
}

const deps = {
  now: () => now,
  send: async (params: { idempotencyKey: string; moduleName: string }) => {
    sends.push({ idempotencyKey: params.idempotencyKey, moduleName: params.moduleName });
    return sendResult;
  },
  notify: async (input: { type: string; userId: string; data?: Record<string, unknown> }) => {
    // Mirrors createNotification: insert errors resolve { ok: false }, never throw.
    if (!notifyResult.ok) return { ok: false as const };
    notifications.push({ type: input.type, userId: input.userId, data: input.data ?? {} });
    return { ok: true as const };
  },
};

function fixtureCourse(): { courseId: string; course: CourseraModuleMapCourse } {
  const raw = JSON.parse(readFileSync(new URL('../../data/coursera/module-map.json', import.meta.url), 'utf8')) as {
    courses: Array<{ courseraCourseId: string }>;
  };
  for (const entry of raw.courses) {
    const course = getCourseModuleMap(entry.courseraCourseId);
    if (!course) continue;
    const counted = course.modules.filter((mod) => requiredItemIds(mod).length > 0);
    const first = counted[0];
    if (counted.length >= 2 && first && requiredItemIds(first).length >= 2) {
      return { courseId: entry.courseraCourseId, course };
    }
  }
  throw new Error('no fixture course with two counted modules');
}

async function finish(courseId: string, itemId: string, live = true): Promise<ModuleCompletionDecision> {
  const result = await evaluateModuleCompletion({
    userId: 'user-1',
    courseraCourseId: courseId,
    itemId,
    learnerActivityAt: new Date('2026-12-04T15:00:00.000Z'),
    organizationId: ORG,
    source: live ? 'coursera-webhook' : 'backfill',
    live,
  }, db() as never, deps as never);
  return result.decision;
}

test('sends once for a completed module', async () => {
  reset();
  const { courseId, course } = fixtureCourse();
  const first = course.modules.find((mod) => requiredItemIds(mod).length >= 2)!;
  const required = requiredItemIds(first);
  completeItems(required);
  assert.equal(await finish(courseId, required[0]!), 'sent');
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.idempotencyKey, `module_completed:user-1:${course.courseSlug}:${first.moduleKey}`);
  assert.equal(notifications[0]?.type, 'module_complete');
  assert.equal(notices[0]?.emailStatus, 'sent');
  assert.ok(notices[0]?.sentAt instanceof Date);
});

test('a replay of the same completion does not resend', async () => {
  reset();
  const { courseId, course } = fixtureCourse();
  const first = course.modules.find((mod) => requiredItemIds(mod).length >= 2)!;
  const required = requiredItemIds(first);
  completeItems(required);
  assert.equal(await finish(courseId, required[0]!), 'sent');
  assert.equal(await finish(courseId, required[0]!), 'duplicate');
  assert.equal(sends.length, 1);
});

test('out-of-order completions send only when every required item is done', async () => {
  reset();
  const { courseId, course } = fixtureCourse();
  const first = course.modules.find((mod) => requiredItemIds(mod).length >= 2)!;
  const required = requiredItemIds(first);
  const last = required[required.length - 1]!;
  completeItems(required.slice(0, -1));
  assert.equal(await finish(courseId, required[0]!), 'incomplete');
  assert.equal(sends.length, 0);
  completeItems([last]);
  assert.equal(await finish(courseId, last), 'sent');
  assert.equal(sends.length, 1);
});

test('a retake after the module was sent does not resend', async () => {
  reset();
  const { courseId, course } = fixtureCourse();
  const first = course.modules.find((mod) => requiredItemIds(mod).length >= 2)!;
  const required = requiredItemIds(first);
  completeItems(required);
  assert.equal(await finish(courseId, required[0]!), 'sent');
  assert.equal(await finish(courseId, required[0]!), 'duplicate');
  assert.equal(sends.length, 1);
});

test('an opted-out learner is claimed and not emailed', async () => {
  reset();
  notificationsUpdates = false;
  const { courseId, course } = fixtureCourse();
  const first = course.modules.find((mod) => requiredItemIds(mod).length >= 1)!;
  completeItems(requiredItemIds(first));
  assert.equal(await finish(courseId, requiredItemIds(first)[0]!), 'opted-out');
  assert.equal(sends.length, 0);
  assert.equal(notifications.length, 0);
  assert.equal(notices[0]?.emailStatus, 'opted_out');
  assert.equal(notices[0]?.sentAt, null);
  assert.equal(await finish(courseId, requiredItemIds(first)[0]!), 'duplicate');
});

test('the final counted module does not send a module email', async () => {
  reset();
  const { courseId, course } = fixtureCourse();
  const counted = course.modules.filter((mod) => requiredItemIds(mod).length > 0);
  for (const mod of counted) {
    completeItems(requiredItemIds(mod));
  }
  const last = counted[counted.length - 1]!;
  assert.equal(await finish(courseId, requiredItemIds(last)[0]!), 'final-module');
  assert.equal(sends.length, 0);
  assert.equal(notices.length, 0);
});

test('an unknown course is a no-op', async () => {
  reset();
  assert.equal(await finish('not-a-course', 'not-an-item'), 'unknown-course');
  assert.equal(sends.length, 0);
});

test('enterprise sync and backfill do not send', async () => {
  reset();
  const { courseId, course } = fixtureCourse();
  const first = course.modules.find((mod) => requiredItemIds(mod).length >= 1)!;
  completeItems(requiredItemIds(first));
  assert.equal(await finish(courseId, requiredItemIds(first)[0]!, false), 'not-live');
  const enterprise = await evaluateModuleCompletion({
    userId: 'user-1',
    courseraCourseId: courseId,
    itemId: requiredItemIds(first)[0],
    organizationId: ORG,
    source: 'coursera-enterprise-sync',
    live: false,
  }, db() as never, deps as never);
  assert.equal(enterprise.decision, 'not-live');
  assert.equal(sends.length, 0);
  assert.equal(notices.length, 0);
});

test('a transient send failure clears the claim', async () => {
  reset();
  sendResult = { ok: false, error: 'provider down' };
  const { courseId, course } = fixtureCourse();
  const first = course.modules.find((mod) => requiredItemIds(mod).length >= 1)!;
  completeItems(requiredItemIds(first));
  assert.equal(await finish(courseId, requiredItemIds(first)[0]!), 'send-failed');
  assert.equal(notices.length, 0);
  sendResult = { ok: true };
  assert.equal(await finish(courseId, requiredItemIds(first)[0]!), 'sent');
  assert.equal(sends.length, 2);
});

test('a deleted learner does not send', async () => {
  reset();
  deletedAt = new Date('2026-01-01T00:00:00.000Z');
  const { courseId, course } = fixtureCourse();
  const first = course.modules.find((mod) => requiredItemIds(mod).length >= 1)!;
  completeItems(requiredItemIds(first));
  assert.equal(await finish(courseId, requiredItemIds(first)[0]!), 'deleted');
  assert.equal(notices.length, 0);
});

test('an empty required set is never complete', async () => {
  reset();
  const raw = JSON.parse(readFileSync(new URL('../../data/coursera/module-map.json', import.meta.url), 'utf8')) as {
    courses: Array<{ courseraCourseId: string }>;
  };
  const empty = raw.courses
    .map((entry) => ({ courseId: entry.courseraCourseId, course: getCourseModuleMap(entry.courseraCourseId) }))
    .find((entry) => entry.course?.modules.some((mod) => requiredItemIds(mod).length === 0 && mod.items.length > 0));
  assert.ok(empty?.course, 'map should contain a module with no required items');
  const mod = empty.course.modules.find((entry) => requiredItemIds(entry).length === 0 && entry.items.length > 0)!;
  completeItems(mod.items.map((item) => item.itemId));
  assert.equal(await finish(empty.courseId, mod.items[0]!.itemId), 'incomplete');
  assert.equal(sends.length, 0);
});

test('course completion honours notificationsUpdates', () => {
  const source = readFileSync(new URL('./courseCompletion.ts', import.meta.url), 'utf8');
  assert.match(source, /notificationsUpdates:\s*true/);
  assert.match(source, /shouldSendMemberEmail/);
  assert.match(source, /dbUser\.notificationsUpdates !== false/);
  const emailCall = source.lastIndexOf('sendCourseCompletedEmail');
  const gate = source.indexOf('if (shouldSendMemberEmail)');
  assert.ok(gate !== -1 && gate < emailCall);
});

function firstCounted() {
  const { courseId, course } = fixtureCourse();
  const first = course.modules.find((mod) => requiredItemIds(mod).length >= 1)!;
  return { courseId, course, first, required: requiredItemIds(first) };
}

/** Read through a call so assertion narrowing on an earlier read does not stick. */
function noticeRow(): Notice | undefined {
  return notices[0];
}

function seedClaim(course: CourseraModuleMapCourse, moduleKey: string, claimedAt: Date, emailStatus: string | null = null) {
  notices.push({
    userId: 'user-1',
    programSlug: 'google-it-support',
    courseSlug: course.courseSlug,
    courseraCourseId: 'seed',
    moduleKey,
    contentVersion: course.contentVersion,
    claimedAt,
    sentAt: null,
    emailStatus,
    noticeCreatedAt: null,
    noticeClaimedAt: null,
  });
}

test('a stale unsent claim is retaken and sent once', async () => {
  reset();
  const { courseId, course, first, required } = firstCounted();
  completeItems(required);
  seedClaim(course, first.moduleKey, new Date(now.getTime() - 16 * 60 * 1000));
  assert.equal(await finish(courseId, required[0]!), 'sent');
  assert.equal(sends.length, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.emailStatus, 'sent');
  assert.equal(await finish(courseId, required[0]!), 'duplicate');
  assert.equal(sends.length, 1);
});

test('a fresh unsent claim is not retaken', async () => {
  reset();
  const { courseId, course, first, required } = firstCounted();
  completeItems(required);
  seedClaim(course, first.moduleKey, new Date(now.getTime() - 5 * 60 * 1000));
  assert.equal(await finish(courseId, required[0]!), 'duplicate');
  assert.equal(sends.length, 0);
  assert.equal(notices[0]?.emailStatus, null);
});

test('an opted-out claim is never retaken', async () => {
  reset();
  const { courseId, course, first, required } = firstCounted();
  completeItems(required);
  seedClaim(course, first.moduleKey, new Date(now.getTime() - 60 * 60 * 1000), 'opted_out');
  notificationsUpdates = true;
  assert.equal(await finish(courseId, required[0]!), 'duplicate');
  assert.equal(sends.length, 0);
  assert.equal(notices[0]?.emailStatus, 'opted_out');
});

test('another org or the same account name on a different homepage does not satisfy items', async () => {
  reset();
  const { courseId, first, required } = firstCounted();
  identityRows.push({
    organizationId: ORG,
    courseraEmail: null,
    actorIdentifier: 'ada-account',
    actorHomePage: HOME,
  });
  completeItems(required, {
    actorEmail: null,
    actorAccountName: 'ada-account',
    actorHomePage: OTHER_HOME,
  });
  completeItems(required, {
    organizationId: OTHER_ORG,
    actorEmail: null,
    actorAccountName: 'ada-account',
    actorHomePage: HOME,
  });
  assert.equal(await finish(courseId, required[0]!), 'incomplete');
  assert.equal(sends.length, 0);
  completeItems(required, {
    actorEmail: null,
    actorAccountName: 'ada-account',
    actorHomePage: HOME,
  });
  assert.equal(await finish(courseId, required[0]!), 'sent');
  assert.equal(sends.length, 1);
});

test('a failed notice is retried on the next live event without a second email', async () => {
  reset();
  const { courseId, required } = firstCounted();
  completeItems(required);
  notifyResult = { ok: false };
  assert.equal(await finish(courseId, required[0]!), 'sent');
  assert.equal(sends.length, 1);
  assert.equal(notifications.length, 0);
  assert.equal(noticeRow()?.noticeCreatedAt, null);
  assert.equal(noticeRow()?.noticeClaimedAt, null, 'failed notice releases its lease');
  notifyResult = { ok: true };
  assert.equal(await finish(courseId, required[0]!), 'duplicate');
  assert.equal(sends.length, 1);
  assert.equal(notifications.length, 1);
  assert.ok(noticeRow()?.noticeCreatedAt instanceof Date);
  assert.equal(await finish(courseId, required[0]!), 'duplicate');
  assert.equal(notifications.length, 1, 'a delivered notice is not created again');
  assert.equal(sends.length, 1);
});

test('a stale notice lease after a crash reuses the inserted notice instead of adding another', async () => {
  reset();
  const { courseId, course, first, required } = firstCounted();
  completeItems(required);
  seedClaim(course, first.moduleKey, new Date(now.getTime() - 60 * 60 * 1000), 'sent');
  const row = noticeRow()!;
  row.sentAt = new Date(now.getTime() - 60 * 60 * 1000);
  row.noticeClaimedAt = new Date(now.getTime() - 5 * 60 * 1000);
  notifications.push({
    type: 'module_complete',
    userId: 'user-1',
    data: { courseSlug: course.courseSlug, moduleKey: first.moduleKey },
  });
  assert.equal(await finish(courseId, required[0]!), 'duplicate');
  assert.equal(noticeRow()?.noticeCreatedAt, null, 'a fresh notice lease is not retaken');
  now = new Date(now.getTime() + 16 * 60 * 1000);
  assert.equal(await finish(courseId, required[0]!), 'duplicate');
  assert.equal(notifications.length, 1);
  assert.ok(noticeRow()?.noticeCreatedAt instanceof Date);
  assert.equal(sends.length, 0);
});

test('two concurrent retakes of a stale claim produce one winner', async () => {
  reset();
  const { courseId, course, first, required } = firstCounted();
  completeItems(required);
  seedClaim(course, first.moduleKey, new Date(now.getTime() - 20 * 60 * 1000));
  const [firstDecision, secondDecision] = await Promise.all([
    finish(courseId, required[0]!),
    finish(courseId, required[0]!),
  ]);
  assert.deepEqual([firstDecision, secondDecision].sort(), ['duplicate', 'sent']);
  assert.equal(sends.length, 1);
  assert.equal(notices.filter((row) => row.emailStatus === 'sent').length, 1);
  assert.equal(notifications.length, 1);
});

test('a claim whose release failed after a send error is retried once its lease expires', async () => {
  reset();
  const { courseId, required } = firstCounted();
  completeItems(required);
  sendResult = { ok: false, error: 'provider down' };
  deleteClaimFails = true;
  assert.equal(await finish(courseId, required[0]!), 'send-failed');
  assert.equal(notices.length, 1, 'the stranded claim stays');
  assert.equal(noticeRow()?.emailStatus, 'pending');
  sendResult = { ok: true };
  deleteClaimFails = false;
  assert.equal(await finish(courseId, required[0]!), 'duplicate', 'inside the lease nobody retakes it');
  assert.equal(sends.length, 1);
  now = new Date(now.getTime() + 16 * 60 * 1000);
  assert.equal(await finish(courseId, required[0]!), 'sent');
  assert.equal(sends.length, 2);
  assert.equal(noticeRow()?.emailStatus, 'sent');
  assert.equal(notifications.length, 1);
});

test('an opted-out claim is written terminal and stays terminal after opting back in', async () => {
  reset();
  notificationsUpdates = false;
  const { courseId, required } = firstCounted();
  completeItems(required);
  assert.equal(await finish(courseId, required[0]!), 'opted-out');
  assert.equal(noticeRow()?.emailStatus, 'opted_out');
  notificationsUpdates = true;
  now = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  assert.equal(await finish(courseId, required[0]!), 'duplicate');
  assert.equal(sends.length, 0);
  assert.equal(notifications.length, 0);
  assert.equal(noticeRow()?.emailStatus, 'opted_out');
});

test('an account mapping without a homepage does not match a statement that has one', async () => {
  reset();
  const { courseId, required } = firstCounted();
  identityRows.push({ organizationId: ORG, courseraEmail: null, actorIdentifier: 'ada-account', actorHomePage: null });
  completeItems(required, { actorEmail: null, actorAccountName: 'ada-account', actorHomePage: HOME });
  completeItems(required, { actorEmail: null, actorAccountName: 'ADA-ACCOUNT', actorHomePage: null });
  assert.equal(await finish(courseId, required[0]!), 'incomplete');
  completeItems(required, { actorEmail: null, actorAccountName: 'ada-account', actorHomePage: null });
  assert.equal(await finish(courseId, required[0]!), 'sent');
});

test('an identity mapping from another organization is not used', async () => {
  reset();
  const { courseId, required } = firstCounted();
  identityRows.push({ organizationId: OTHER_ORG, courseraEmail: 'ada@other.example', actorIdentifier: null, actorHomePage: null });
  completeItems(required, { actorEmail: 'ada@other.example' });
  assert.equal(await finish(courseId, required[0]!), 'incomplete');
  assert.equal(sends.length, 0);
});

test('a resolved organization that is not the learner\'s does not evaluate', async () => {
  reset();
  const { courseId, required } = firstCounted();
  completeItems(required, { organizationId: OTHER_ORG });
  const result = await evaluateModuleCompletion({
    userId: 'user-1',
    courseraCourseId: courseId,
    itemId: required[0],
    organizationId: OTHER_ORG,
    source: 'coursera-webhook',
    live: true,
  }, db() as never, deps as never);
  assert.equal(result.decision, 'other-organization');
  assert.equal(sends.length, 0);
  assert.equal(notices.length, 0);
});

test('the pipeline passes its resolved organization to the evaluator', () => {
  const source = readFileSync(new URL('../xapi/inboundStatementPipeline.ts', import.meta.url), 'utf8');
  const call = source.slice(source.indexOf('evaluateModuleCompletion({'));
  assert.match(call.slice(0, 600), /organizationId: expectedOrganizationId \?\? dbUser\.organizationId/);
});

function completeWholeCourse(course: CourseraModuleMapCourse) {
  for (const mod of course.modules.filter((entry) => requiredItemIds(entry).length > 0)) {
    completeItems(requiredItemIds(mod));
  }
}

test('a lost notice is retried after every module is complete, without a second email', async () => {
  reset();
  const { courseId, course, required } = firstCounted();
  completeItems(required);
  notifyResult = { ok: false };
  assert.equal(await finish(courseId, required[0]!), 'sent');
  assert.equal(noticeRow()?.noticeCreatedAt, null);
  notifyResult = { ok: true };
  completeWholeCourse(course);
  assert.equal(await finish(courseId, required[0]!), 'duplicate');
  assert.equal(sends.length, 1, 'no new email');
  assert.equal(notifications.length, 1, 'the missing notice is created');
  assert.ok(noticeRow()?.noticeCreatedAt instanceof Date);
});

test('a stale pending email for an earlier module is recovered after the course is fully complete', async () => {
  reset();
  const { courseId, course, first, required } = firstCounted();
  completeWholeCourse(course);
  seedClaim(course, first.moduleKey, new Date(now.getTime() - 20 * 60 * 1000), 'pending');
  assert.equal(await finish(courseId, required[0]!), 'sent');
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.idempotencyKey, `module_completed:user-1:${course.courseSlug}:${first.moduleKey}`);
  assert.equal(notices.length, 1, 'recovery never inserts a new claim');
  assert.equal(noticeRow()?.emailStatus, 'sent');
  assert.equal(notifications.length, 1);
});

test('once every module is complete, a module with no claim is skipped and never claimed', async () => {
  reset();
  const { courseId, course } = fixtureCourse();
  const counted = course.modules.filter((mod) => requiredItemIds(mod).length > 0);
  const [first, ...rest] = counted;
  completeItems(requiredItemIds(first!));
  assert.equal(await finish(courseId, requiredItemIds(first!)[0]!), 'sent');
  for (const mod of rest) completeItems(requiredItemIds(mod));
  const last = rest[rest.length - 1]!;
  assert.equal(await finish(courseId, requiredItemIds(last)[0]!), 'final-module');
  assert.equal(sends.length, 1, 'no email for the final module');
  assert.equal(notices.length, 1, 'no claim row for the final module');
  assert.equal(notifications.length, 1);
  now = new Date(now.getTime() + 60 * 60 * 1000);
  assert.equal(await finish(courseId, requiredItemIds(last)[0]!), 'final-module');
  assert.equal(sends.length, 1);
  assert.equal(notices.length, 1);
});
