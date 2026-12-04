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
  sentAt: Date | null;
  emailStatus: string | null;
};

const sends: Array<{ idempotencyKey: string; moduleName: string }> = [];
const notifications: Array<{ type: string }> = [];
const notices: Notice[] = [];
const completed = new Set<string>();
let sendResult: { ok: boolean; skipped?: boolean; error?: string } = { ok: true };
let notificationsUpdates = true;
let deletedAt: Date | null = null;

function reset() {
  sends.length = 0;
  notifications.length = 0;
  notices.length = 0;
  completed.clear();
  sendResult = { ok: true };
  notificationsUpdates = true;
  deletedAt = null;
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
        courseEnrollments: [{ programSlug: 'google-it-support', isPrimary: true }],
      }),
    },
    courseraIdentityMapping: { findMany: async () => [] },
    xapiStatement: {
      findMany: async (args: { where: { courseItemId: { in: string[] } } }) =>
        args.where.courseItemId.in
          .filter((itemId) => completed.has(itemId))
          .map((courseItemId) => ({ courseItemId })),
    },
    moduleCompletionNotice: {
      createMany: async (args: { data: Omit<Notice, 'sentAt' | 'emailStatus'> }) => {
        const exists = notices.some((row) =>
          row.userId === args.data.userId
          && row.programSlug === args.data.programSlug
          && row.courseSlug === args.data.courseSlug
          && row.moduleKey === args.data.moduleKey);
        if (exists) return { count: 0 };
        notices.push({ ...args.data, sentAt: null, emailStatus: null });
        return { count: 1 };
      },
      updateMany: async (args: { where: { moduleKey: string }; data: { sentAt?: Date; emailStatus: string } }) => {
        let count = 0;
        for (const row of notices) {
          if (row.moduleKey === args.where.moduleKey && row.sentAt === null) {
            if (args.data.sentAt) row.sentAt = args.data.sentAt;
            row.emailStatus = args.data.emailStatus;
            count += 1;
          }
        }
        return { count };
      },
      deleteMany: async (args: { where: { moduleKey: string } }) => {
        const before = notices.length;
        for (let index = notices.length - 1; index >= 0; index -= 1) {
          const row = notices[index];
          if (row?.moduleKey === args.where.moduleKey && row.sentAt === null) notices.splice(index, 1);
        }
        return { count: before - notices.length };
      },
    },
  };
}

const deps = {
  send: async (params: { idempotencyKey: string; moduleName: string }) => {
    sends.push({ idempotencyKey: params.idempotencyKey, moduleName: params.moduleName });
    return sendResult;
  },
  notify: async (input: { type: string }) => {
    notifications.push({ type: input.type });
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
  for (const itemId of required) completed.add(itemId);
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
  for (const itemId of required) completed.add(itemId);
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
  for (const itemId of required.slice(0, -1)) completed.add(itemId);
  assert.equal(await finish(courseId, required[0]!), 'incomplete');
  assert.equal(sends.length, 0);
  completed.add(last);
  assert.equal(await finish(courseId, last), 'sent');
  assert.equal(sends.length, 1);
});

test('a retake after the module was sent does not resend', async () => {
  reset();
  const { courseId, course } = fixtureCourse();
  const first = course.modules.find((mod) => requiredItemIds(mod).length >= 2)!;
  const required = requiredItemIds(first);
  for (const itemId of required) completed.add(itemId);
  assert.equal(await finish(courseId, required[0]!), 'sent');
  assert.equal(await finish(courseId, required[0]!), 'duplicate');
  assert.equal(sends.length, 1);
});

test('an opted-out learner is claimed and not emailed', async () => {
  reset();
  notificationsUpdates = false;
  const { courseId, course } = fixtureCourse();
  const first = course.modules.find((mod) => requiredItemIds(mod).length >= 1)!;
  for (const itemId of requiredItemIds(first)) completed.add(itemId);
  assert.equal(await finish(courseId, requiredItemIds(first)[0]!), 'opted-out');
  assert.equal(sends.length, 0);
  assert.equal(notifications.length, 0);
  assert.equal(notices[0]?.emailStatus, 'opted-out');
  assert.equal(notices[0]?.sentAt, null);
  assert.equal(await finish(courseId, requiredItemIds(first)[0]!), 'duplicate');
});

test('the final counted module does not send a module email', async () => {
  reset();
  const { courseId, course } = fixtureCourse();
  const counted = course.modules.filter((mod) => requiredItemIds(mod).length > 0);
  for (const mod of counted) {
    for (const itemId of requiredItemIds(mod)) completed.add(itemId);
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
  for (const itemId of requiredItemIds(first)) completed.add(itemId);
  assert.equal(await finish(courseId, requiredItemIds(first)[0]!, false), 'not-live');
  const enterprise = await evaluateModuleCompletion({
    userId: 'user-1',
    courseraCourseId: courseId,
    itemId: requiredItemIds(first)[0],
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
  for (const itemId of requiredItemIds(first)) completed.add(itemId);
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
  for (const itemId of requiredItemIds(first)) completed.add(itemId);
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
  for (const item of mod.items) completed.add(item.itemId);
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
