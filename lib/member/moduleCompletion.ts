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

type ModuleCompletionDeps = {
  send?: typeof sendModuleCompletedEmailDefault;
  notify?: typeof createNotificationDefault;
  now?: () => Date;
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
 * That rule only forbids a NEW claim. Work already claimed for a module (a
 * stale pending email, a sent email whose in-app notice was lost) is still
 * recovered after the course is complete, because by then every counted
 * module looks final.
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
  /** Organization the inbound pipeline already resolved for this statement. */
  organizationId: string;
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
  | 'other-organization'
  | 'sent'
  | 'send-failed';

type LearnerIdentity = {
  email: string | null;
  accountName: string | null;
  homePage: string | null;
};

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
        organizationId: true;
        courseEnrollments: { select: { programSlug: true; isPrimary: true } };
      };
    }): Promise<{
      email: string;
      fullName: string | null;
      deletedAt: Date | null;
      notificationsUpdates: boolean;
      enrolledProgram: string | null;
      organizationId: string;
      courseEnrollments: Array<{ programSlug: string; isPrimary: boolean }>;
    } | null>;
  };
  courseraIdentityMapping: {
    findMany(args: {
      where: { userId: string; organizationId: string };
      select: { courseraEmail: true; actorIdentifier: true; actorHomePage: true };
    }): Promise<Array<{ courseraEmail: string | null; actorIdentifier: string | null; actorHomePage: string | null }>>;
  };
  xapiStatement: {
    findMany(args: {
      where: {
        organizationId: string;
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
        claimedAt: Date;
        emailStatus: string;
      };
      skipDuplicates: true;
    }): Promise<{ count: number }>;
    updateMany(args: {
      where: Record<string, unknown>;
      data: {
        sentAt?: Date;
        emailStatus?: string;
        claimedAt?: Date;
        contentVersion?: string;
        noticeClaimedAt?: Date | null;
        noticeCreatedAt?: Date;
      };
    }): Promise<{ count: number }>;
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
  };
  notification: {
    findFirst(args: {
      where: Record<string, unknown>;
      select: { id: true };
    }): Promise<{ id: string } | null>;
  };
};

/** A stranded claim older than this may be taken by the next live event. */
const CLAIM_LEASE_MS = 15 * 60 * 1000;

/** Only these claims may be retaken. 'opted_out', 'sent' and 'skipped' are terminal. */
const RETRYABLE_EMAIL_STATUS = [null, 'pending'] as const;

/** Terminal: updates were off when the module completed. Never retaken or backfilled. */
const OPTED_OUT_STATUS = 'opted_out';

function normalizeEmail(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase() ?? '';
  return trimmed || null;
}

function normalizeAccount(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed || null;
}

/**
 * Email identities match actorEmail (persisted lowercased). Account identities
 * match actorAccountName and actorHomePage together, exactly as
 * lib/xapi/mappings.ts getMappingByActorInOrg pairs them:
 * `actor_identifier = name AND COALESCE(actor_home_page, '') = homePage`.
 * persistXapiStatement stores an empty homepage as null, so a mapping without
 * a homepage matches only statements whose homepage is null.
 */
function completionIdentityFilter(identities: readonly LearnerIdentity[]): Array<Record<string, unknown>> {
  const clauses: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const identity of identities) {
    const email = normalizeEmail(identity.email);
    if (email && !seen.has(`email:${email}`)) {
      seen.add(`email:${email}`);
      clauses.push({ actorEmail: { equals: email, mode: 'insensitive' as const } });
    }
    const accountName = normalizeAccount(identity.accountName);
    if (!accountName) continue;
    const homePage = normalizeAccount(identity.homePage);
    const accountKey = `account:${accountName}|${homePage ?? ''}`;
    if (seen.has(accountKey)) continue;
    seen.add(accountKey);
    clauses.push({
      actorAccountName: accountName,
      actorHomePage: homePage,
    });
  }
  return clauses;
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
  organizationId: string,
  identities: readonly LearnerIdentity[],
  courseraCourseId: string,
  itemIds: readonly string[],
): Promise<Set<string>> {
  const identity = completionIdentityFilter(identities);
  if (itemIds.length === 0 || identity.length === 0) return new Set();
  const rows = await db.xapiStatement.findMany({
    where: {
      organizationId,
      courseId: courseraCourseId,
      courseItemId: { in: [...itemIds] },
      OR: itemCompletionWhere(),
      AND: [{ OR: identity }],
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
  const now = deps.now ?? (() => new Date());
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
        organizationId: true,
        courseEnrollments: { select: { programSlug: true, isPrimary: true } },
      },
    });
    if (!user || user.deletedAt) return { decision: 'deleted' };

    const programSlug = user.courseEnrollments.find((row) => row.isPrimary)?.programSlug
      ?? user.enrolledProgram
      ?? null;
    if (!programSlug) return { decision: 'no-program' };

    const organizationId = args.organizationId.trim();
    if (!organizationId || user.organizationId !== organizationId) {
      return { decision: 'other-organization' };
    }

    const mappings = await db.courseraIdentityMapping.findMany({
      where: { userId: args.userId, organizationId },
      select: { courseraEmail: true, actorIdentifier: true, actorHomePage: true },
    });
    const identities: LearnerIdentity[] = [
      { email: user.email, accountName: null, homePage: null },
      ...mappings.map((row) => ({
        email: row.courseraEmail,
        accountName: row.actorIdentifier,
        homePage: row.actorHomePage,
      })),
    ];

    const allRequired = course.modules.flatMap((mod) => requiredItemIds(mod));
    const done = await completedItemIdsFor(db, organizationId, identities, courseraCourseId, allRequired);
    if (!moduleIsComplete(required, done)) return { decision: 'incomplete' };

    const completedModuleKeys = new Set(
      course.modules
        .filter((mod) => moduleIsComplete(requiredItemIds(mod), done))
        .map((mod) => mod.moduleKey),
    );
    // Once every counted module is complete, every one of them looks "final".
    // That must not strand work claimed earlier, so this does not return
    // early: it only forbids a NEW claim below. An existing claim for this
    // module is still recovered (stale pending email retaken under the lease,
    // missing notice retried); only a module with no claim is skipped.
    const isFinal = isFinalCountedModule(course, current.moduleKey, completedModuleKeys);

    const claimKey = {
      userId: args.userId,
      programSlug,
      courseSlug: course.courseSlug,
      moduleKey: current.moduleKey,
    };

    /**
     * The in-app notice has its own lease (noticeClaimedAt) and done marker
     * (noticeCreatedAt), set only after the row exists. It is attempted only
     * once the email is stamped (sentAt not null), so retrying it never
     * re-enters the email path. A stale notice lease is retaken like the email
     * lease. Before inserting, an existing module_complete row for the same
     * module is reused, so a crash after the insert does not create a second.
     */
    /** Resolves true when this call took the notice lease: an existing sent row still needed its notice. */
    const deliverMissingNotice = async (): Promise<boolean> => {
      try {
        const noticeAt = now();
        const reserved = await db.moduleCompletionNotice.updateMany({
          where: {
            ...claimKey,
            sentAt: { not: null },
            noticeCreatedAt: null,
            AND: [{
              OR: [
                { noticeClaimedAt: null },
                { noticeClaimedAt: { lt: new Date(noticeAt.getTime() - CLAIM_LEASE_MS) } },
              ],
            }],
          },
          data: { noticeClaimedAt: noticeAt },
        });
        if (reserved.count !== 1) return false;

        const existing = await db.notification.findFirst({
          where: {
            userId: args.userId,
            type: 'module_complete',
            AND: [
              { data: { path: ['courseSlug'], equals: course.courseSlug } },
              { data: { path: ['moduleKey'], equals: current.moduleKey } },
            ],
          },
          select: { id: true },
        });
        let created = Boolean(existing);
        if (!created) {
          // createNotification swallows insert errors and resolves { ok: false }.
          const result = await createNotification({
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
            return { ok: false };
          });
          created = result?.ok === true;
        }
        await db.moduleCompletionNotice.updateMany({
          where: { ...claimKey, noticeClaimedAt: noticeAt, noticeCreatedAt: null },
          data: created ? { noticeCreatedAt: now() } : { noticeClaimedAt: null },
        });
        return true;
      } catch (error) {
        // A failed release leaves the notice lease to expire; the next live
        // event retries the notice only.
        console.error('[module-completion] in-app notice bookkeeping failed:', error);
        return true;
      }
    };

    // Opt-out is decided when the claim is written, so it is terminal in the
    // same statement: no later failure can leave it retryable.
    const claimStatus = user.notificationsUpdates ? 'pending' : OPTED_OUT_STATUS;
    const claimedAt = now();
    let ownsClaim = false;
    // The final module never gets a new claim, so it never gets a new email.
    if (!isFinal) {
      try {
        const claim = await db.moduleCompletionNotice.createMany({
          data: {
            ...claimKey,
            courseraCourseId,
            contentVersion: course.contentVersion,
            claimedAt,
            emailStatus: claimStatus,
          },
          skipDuplicates: true,
        });
        ownsClaim = claim.count === 1;
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) {
          throw error;
        }
      }
    }
    if (!ownsClaim) {
      // A crash after the claim, or a delete that failed after a transient
      // send error, leaves sentAt null. Only a lease older than the window and
      // still pending (never opted_out/sent/skipped) may be taken, and only by
      // this single conditional update, so exactly one caller wins.
      const retaken = await db.moduleCompletionNotice.updateMany({
        where: {
          ...claimKey,
          sentAt: null,
          claimedAt: { lt: new Date(claimedAt.getTime() - CLAIM_LEASE_MS) },
          AND: [{ OR: RETRYABLE_EMAIL_STATUS.map((emailStatus) => ({ emailStatus })) }],
        },
        data: { claimedAt, contentVersion: course.contentVersion, emailStatus: claimStatus },
      });
      ownsClaim = retaken.count === 1;
    }
    if (!ownsClaim) {
      const recoveredNotice = await deliverMissingNotice();
      // Nothing of an earlier claim left to recover: the final module is
      // skipped, and the course-completed email covers it.
      return { decision: isFinal && !recoveredNotice ? 'final-module' : 'duplicate' };
    }

    if (claimStatus === OPTED_OUT_STATUS) {
      // Terminal. sentAt stays null and the lease never retakes this row, even
      // if the learner later turns updates back on. No email, no notice.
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
      // Release only our own claim. If this delete fails, the lease expires
      // and a later live event retakes it.
      await db.moduleCompletionNotice.deleteMany({
        where: { ...claimKey, sentAt: null, claimedAt },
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

    await deliverMissingNotice();
    return { decision: 'sent' };
  } catch (error) {
    console.error('[module-completion] evaluation failed:', error);
    return { decision: 'send-failed' };
  }
}
