import 'server-only';

import { Prisma } from '@prisma/client';

import {
  findModuleForItem,
  getCourseModuleMap,
  requiredItemIds,
  type CourseraModuleMapCourse,
  type CourseraModuleMapModule,
} from '@/lib/coursera/moduleMap';
import { prisma } from '@/lib/db/prisma';
import { runBulkEmailOperation } from '@/lib/email/pacing';
import { sendModuleCompletedEmail as sendModuleCompletedEmailDefault } from '@/lib/email';
import { createNotification as createNotificationDefault } from '@/lib/notifications/create';

export type ModuleCompletionDeps = {
  send?: typeof sendModuleCompletedEmailDefault;
  notify?: typeof createNotificationDefault;
};

/**
 * A module email is a live observation of item completions already stored in
 * `xapi_statements`. Replay, auto-heal, enterprise sync and CSV import must
 * pass `live: false` (the default): they may have written the same rows, but
 * they must not send.
 *
 * Opt-out (`notificationsUpdates === false`) and a deleted account still
 * claim the module. The claim is the "already observed" record, so a later
 * preference change or restore does not backfill the email. Nothing is sent.
 *
 * A module whose required set is empty is never complete. Treating it as
 * vacuously complete would email learners for ungraded-lab / widget modules.
 *
 * The final counted module sends no module email: once every module that has
 * at least one required item is complete, the course-completed email covers it.
 *
 * Failures are logged and swallowed. xAPI ingestion must not see them.
 */

const COMPLETED_VERBS = ['completed', 'passed'] as const;

export type ModuleCompletionSource =
  | 'coursera-webhook'
  | 'coursera-enterprise-sync'
  | 'backfill'
  | 'csv-import';

export type EvaluateModuleCompletionArgs = {
  userId: string;
  courseraCourseId: string | null | undefined;
  itemId: string | null | undefined;
  learnerActivityAt?: Date | null;
  source: ModuleCompletionSource;
  /** Only a live inbound item completion may send. Defaults to false. */
  live?: boolean;
};

export type ModuleCompletionDecision =
  | 'not-live'
  | 'unknown-course'
  | 'unknown-item'
  | 'no-program'
  | 'incomplete'
  | 'final-module'
  | 'duplicate'
  | 'opted-out'
  | 'deleted'
  | 'sent'
  | 'send-failed';

type ModuleCompletionDb = {
  user: {
    findUnique(args: {
      where: { id: string };
      select: {
        email: true;
        fullName: true;
        deletedAt: true;
        notificationsUpdates: true;
        enrolledProgram: true;
        courseEnrollments: { select: { programSlug: true; isPrimary: true } };
      };
    }): Promise<{
      email: string;
      fullName: string | null;
      deletedAt: Date | null;
      notificationsUpdates: boolean;
      enrolledProgram: string | null;
      courseEnrollments: Array<{ programSlug: string; isPrimary: boolean }>;
    } | null>;
  };
  courseraIdentityMapping: {
    findMany(args: {
      where: { userId: string };
      select: { courseraEmail: true; actorIdentifier: true };
    }): Promise<Array<{ courseraEmail: string | null; actorIdentifier: string | null }>>;
  };
  xapiStatement: {
    findMany(args: {
      where: {
        courseId: string;
        courseItemId: { in: string[] };
        OR: Array<Record<string, unknown>>;
        AND: Array<Record<string, unknown>>;
      };
      select: { courseItemId: true };
      distinct: ['courseItemId'];
    }): Promise<Array<{ courseItemId: string | null }>>;
  };
  moduleCompletionNotice: {
    createMany(args: {
      data: {
        userId: string;
        programSlug: string;
        courseSlug: string;
        courseraCourseId: string;
        moduleKey: string;
        contentVersion: string;
      };
      skipDuplicates: true;
    }): Promise<{ count: number }>;
    updateMany(args: {
      where: {
        userId: string;
        programSlug: string;
        courseSlug: string;
        moduleKey: string;
        sentAt: null;
      };
      data: { sentAt?: Date; emailStatus: string };
    }): Promise<{ count: number }>;
    deleteMany(args: {
      where: {
        userId: string;
        programSlug: string;
        courseSlug: string;
        moduleKey: string;
        sentAt: null;
      };
    }): Promise<{ count: number }>;
  };
};

/** Statements store the actor, not the portal user id. Match the portal email plus mapped Coursera emails and account names. */
function completionIdentityFilter(identities: readonly string[]): Array<Record<string, unknown>> {
  const unique = [...new Set(identities.map((value) => value.trim().toLowerCase()).filter(Boolean))];
  return unique.flatMap((value) => [
    { actorEmail: { equals: value, mode: 'insensitive' as const } },
    { actorAccountName: { equals: value, mode: 'insensitive' as const } },
  ]);
}

/** Verbs and result flags that count as an item completion, matching statementModel. */
export function itemCompletionWhere(): Array<Record<string, unknown>> {
  return [
    { resultCompletion: true },
    { resultSuccess: true },
    ...COMPLETED_VERBS.map((verb) => ({ verb: { contains: verb, mode: 'insensitive' as const } })),
  ];
}

function countedModules(course: CourseraModuleMapCourse): CourseraModuleMapModule[] {
  return course.modules.filter((mod) => requiredItemIds(mod).length > 0);
}

function isFinalCountedModule(
  course: CourseraModuleMapCourse,
  moduleKey: string,
  completedModuleKeys: ReadonlySet<string>,
): boolean {
  const counted = countedModules(course);
  if (!counted.some((mod) => mod.moduleKey === moduleKey)) return false;
  return counted.every((mod) => completedModuleKeys.has(mod.moduleKey));
}

async function completedItemIdsFor(
  db: ModuleCompletionDb,
  identities: readonly string[],
  courseraCourseId: string,
  itemIds: readonly string[],
): Promise<Set<string>> {
  if (itemIds.length === 0 || identities.length === 0) return new Set();
  const rows = await db.xapiStatement.findMany({
    where: {
      courseId: courseraCourseId,
      courseItemId: { in: [...itemIds] },
      OR: itemCompletionWhere(),
      AND: [{ OR: completionIdentityFilter(identities) }],
    },
    select: { courseItemId: true },
    distinct: ['courseItemId'],
  });
  return new Set(rows.map((row) => row.courseItemId).filter((id): id is string => Boolean(id)));
}

function moduleIsComplete(required: readonly string[], done: ReadonlySet<string>): boolean {
  return required.length > 0 && required.every((itemId) => done.has(itemId));
}

/**
 * Evaluate one live item completion. Returns a decision and never throws.
 * `programSlug` is the learner's current program, resolved the same way the
 * inbound pipeline resolves it (primary enrollment, else the legacy mirror).
 */
export async function evaluateModuleCompletion(
  args: EvaluateModuleCompletionArgs,
  db: ModuleCompletionDb = prisma as unknown as ModuleCompletionDb,
  deps: ModuleCompletionDeps = {},
): Promise<{ decision: ModuleCompletionDecision }> {
  const sendModuleCompletedEmail = deps.send ?? sendModuleCompletedEmailDefault;
  const createNotification = deps.notify ?? createNotificationDefault;
  try {
    if (args.live !== true) return { decision: 'not-live' };
    const courseraCourseId = args.courseraCourseId?.trim() ?? '';
    const itemId = args.itemId?.trim() ?? '';
    if (!courseraCourseId || !itemId) return { decision: 'unknown-course' };

    const course = getCourseModuleMap(courseraCourseId);
    if (!course) return { decision: 'unknown-course' };
    const current = findModuleForItem(courseraCourseId, itemId);
    if (!current) return { decision: 'unknown-item' };

    const required = requiredItemIds(current);
    if (required.length === 0) return { decision: 'incomplete' };

    const user = await db.user.findUnique({
      where: { id: args.userId },
      select: {
        email: true,
        fullName: true,
        deletedAt: true,
        notificationsUpdates: true,
        enrolledProgram: true,
        courseEnrollments: { select: { programSlug: true, isPrimary: true } },
      },
    });
    if (!user || user.deletedAt) return { decision: 'deleted' };

    const programSlug = user.courseEnrollments.find((row) => row.isPrimary)?.programSlug
      ?? user.enrolledProgram
      ?? null;
    if (!programSlug) return { decision: 'no-program' };

    const mappings = await db.courseraIdentityMapping.findMany({
      where: { userId: args.userId },
      select: { courseraEmail: true, actorIdentifier: true },
    });
    const identities = [
      user.email,
      ...mappings.flatMap((row) => [row.courseraEmail, row.actorIdentifier]),
    ].filter((value): value is string => Boolean(value));

    const allRequired = course.modules.flatMap((mod) => requiredItemIds(mod));
    const done = await completedItemIdsFor(db, identities, courseraCourseId, allRequired);
    if (!moduleIsComplete(required, done)) return { decision: 'incomplete' };

    const completedModuleKeys = new Set(
      course.modules
        .filter((mod) => moduleIsComplete(requiredItemIds(mod), done))
        .map((mod) => mod.moduleKey),
    );
    if (isFinalCountedModule(course, current.moduleKey, completedModuleKeys)) {
      return { decision: 'final-module' };
    }

    const claimKey = {
      userId: args.userId,
      programSlug,
      courseSlug: course.courseSlug,
      moduleKey: current.moduleKey,
    };
    let claimed = 0;
    try {
      const claim = await db.moduleCompletionNotice.createMany({
        data: {
          ...claimKey,
          courseraCourseId,
          contentVersion: course.contentVersion,
        },
        skipDuplicates: true,
      });
      claimed = claim.count;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return { decision: 'duplicate' };
      }
      throw error;
    }
    if (claimed === 0) return { decision: 'duplicate' };

    if (!user.notificationsUpdates) {
      // Keep the claim (sentAt stays null). emailStatus records why nothing
      // was sent, and a later preference change must not backfill it.
      await db.moduleCompletionNotice.updateMany({
        where: { ...claimKey, sentAt: null },
        data: { emailStatus: 'opted-out' },
      }).catch(() => undefined);
      return { decision: 'opted-out' };
    }

    const counted = countedModules(course);
    const completedCount = counted.filter((mod) => completedModuleKeys.has(mod.moduleKey)).length;
    const next = counted.find((mod) => !completedModuleKeys.has(mod.moduleKey)) ?? null;
    const idempotencyKey = `module_completed:${args.userId}:${course.courseSlug}:${current.moduleKey}`;

    let delivery: { ok: boolean; skipped?: boolean; error?: string };
    try {
      const paced = await runBulkEmailOperation(() => sendModuleCompletedEmail({
        to: user.email,
        fullName: user.fullName ?? '',
        courseName: course.courseName,
        moduleName: current.name,
        completedModules: completedCount,
        totalModules: counted.length,
        nextModuleName: next?.name ?? null,
        idempotencyKey,
      }));
      delivery = paced && typeof paced === 'object' && 'ok' in paced
        ? paced
        : { ok: false, error: 'no result' };
    } catch (error) {
      delivery = { ok: false, error: error instanceof Error ? error.message : 'send failed' };
    }

    const transient = !delivery.ok && delivery.skipped !== true;
    if (transient) {
      await db.moduleCompletionNotice.deleteMany({
        where: { ...claimKey, sentAt: null },
      }).catch((error) => {
        console.error('[module-completion] failed to release claim:', error);
      });
      console.error('[module-completion] send failed:', delivery.error);
      return { decision: 'send-failed' };
    }

    await db.moduleCompletionNotice.updateMany({
      where: { ...claimKey, sentAt: null },
      data: {
        sentAt: new Date(),
        emailStatus: delivery.skipped ? 'skipped' : 'sent',
      },
    }).catch((error) => {
      console.error('[module-completion] sent but could not stamp sentAt:', error);
    });

    await createNotification({
      userId: args.userId,
      type: 'module_complete',
      title: `Module complete: ${current.name}`,
      body: `You finished ${current.name} in ${course.courseName}.`,
      data: {
        programSlug,
        courseSlug: course.courseSlug,
        moduleKey: current.moduleKey,
        link: '/dashboard/program',
      },
    }).catch((error: unknown) => {
      console.error('[module-completion] in-app notification failed:', error);
    });

    return { decision: 'sent' };
  } catch (error) {
    console.error('[module-completion] evaluation failed:', error);
    return { decision: 'send-failed' };
  }
}
