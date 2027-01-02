#!/usr/bin/env node
/**
 * One-off operational backfill: approve `Application` rows that are still
 * `PENDING` even though the active member already has independent proof of
 * staff approval or active training:
 *   1. `User.courseraEnrollmentApproved === true`, OR
 *   2. a `CourseEnrollment` row assigned by staff (`enrolledByAdminId != null`), OR
 *   3. recorded active training progress (`CourseProgress`, non-removed
 *      `CourseraCourseProgress`, or `CourseraBadgeProgress`).
 *
 * Strictly EXCLUDES bare Day-0 `/apply` stubs (`User.enrolledProgram` and/or
 * `CourseEnrollment` with `enrolledByAdminId = null`, `courseraEnrollmentApproved = false`,
 * and zero course/Coursera/badge progress) as well as non-enrolled applicants,
 * so fresh unreviewed applicants are NEVER auto-approved out of the review queue.
 *
 * Dry run by default; nothing is written without `--apply`.
 *
 *   node scripts/prisma-env.js npx tsx scripts/backfill-enrolled-pending-applications.ts
 *   node scripts/prisma-env.js npx tsx scripts/backfill-enrolled-pending-applications.ts --apply
 *
 * Options:
 *   --apply         Flip matched PENDING applications to APPROVED and write a
 *                   transactional AuditLog summary entry per applied batch.
 *   --org <id>      Restrict to active members in this organization.
 *   --user <id>     Restrict to a single member userId.
 *   --sample <n>    Maximum sample candidate IDs to print (default: 20).
 *   --help, -h      Show usage and exit 0.
 *
 * Safety & idempotency:
 *   - Strictly excludes staff, partner, employer, dogfood, and fixture accounts
 *     (`MEMBER_ONLY_WHERE`) as well as soft-deleted users (`deletedAt != null`).
 *   - Never touches `APPROVED`, `DENIED`, or `NEEDS_INFO` applications.
 *   - Re-checks `status: PENDING`, `deletedAt: null`, `MEMBER_ONLY_WHERE`, and
 *     the exact staff-approval / active-training predicates atomically inside
 *     `application.updateMany` so a concurrent staff decision (e.g. `DENIED` /
 *     `NEEDS_INFO`) or seat revocation between scan and apply is never overwritten.
 *   - Re-running `--apply` after completion matches 0 rows and performs 0 writes.
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { ApplicationStatus, Prisma, PrismaClient } from '@prisma/client';

import { MEMBER_ONLY_WHERE } from '../lib/admin/memberOnlyWhere';

export const BACKFILL_ACTION = 'backfill_enrolled_pending_applications' as const;
export const DEFAULT_SAMPLE_LIMIT = 20;
const BATCH_SIZE = 200;

export type QualificationReason =
  | 'coursera_approved'
  | 'admin_enrolled'
  | 'course_progress'
  | 'coursera_course_progress'
  | 'coursera_badge_progress';

export type BackfillOptions = {
  apply: boolean;
  organizationId: string | null;
  userId: string | null;
  sampleLimit: number;
};

export type PendingApplicationSnapshot = {
  id: string;
  userId: string;
  submittedAt: Date | null;
  createdAt: Date;
  user: {
    organizationId: string;
    deletedAt: Date | null;
    enrolledProgram: string | null;
    courseraEnrollmentApproved: boolean;
    courseEnrollments: ReadonlyArray<{ programSlug: string; enrolledByAdminId: string | null }>;
    courseProgress: ReadonlyArray<{ id: string }>;
    courseraCourseProgress: ReadonlyArray<{ id: string; isRemovedFromProgram: boolean }>;
    courseraBadgeProgress: ReadonlyArray<{ id: string }>;
  };
};

export type BackfillCandidate = {
  applicationId: string;
  userId: string;
  organizationId: string;
  programSlug: string | null;
  submittedAt: string | null;
  reasons: QualificationReason[];
};

export type BackfillPlan = {
  scannedPending: number;
  candidates: BackfillCandidate[];
  skippedUnapprovedDay0Signup: number;
  skippedNonEnrolled: number;
  skippedDeletedUser: number;
  byReason: Record<QualificationReason, number>;
};

export type BackfillSummary = {
  mode: 'dry-run' | 'apply';
  organizationId: string | null;
  userId: string | null;
  scannedPending: number;
  matched: number;
  skippedUnapprovedDay0Signup: number;
  skippedNonEnrolled: number;
  skippedDeletedUser: number;
  skippedConcurrent: number;
  updated: number;
  auditLogsWritten: number;
  byReason: Record<QualificationReason, number>;
  sampleCandidates: BackfillCandidate[];
};

/**
 * Minimal Prisma surface needed by the runner so unit tests can exercise
 * dry-run, apply, idempotency, batching, and concurrent-change races without a
 * live Postgres connection.
 */
export type BackfillTxClient = {
  application: {
    updateMany(args: Prisma.ApplicationUpdateManyArgs): Promise<{ count: number }>;
  };
  auditLog: {
    create(args: Prisma.AuditLogCreateArgs): Promise<unknown>;
  };
};

export type BackfillDbClient = {
  application: {
    findMany(args: Prisma.ApplicationFindManyArgs): Promise<PendingApplicationSnapshot[]>;
  };
  $transaction<T>(fn: (tx: BackfillTxClient) => Promise<T>): Promise<T>;
};

function emptyReasonCounts(): Record<QualificationReason, number> {
  return {
    coursera_approved: 0,
    admin_enrolled: 0,
    course_progress: 0,
    coursera_course_progress: 0,
    coursera_badge_progress: 0,
  };
}

export function parseBackfillArgs(argv: readonly string[]): BackfillOptions {
  const options: BackfillOptions = {
    apply: false,
    organizationId: null,
    userId: null,
    sampleLimit: DEFAULT_SAMPLE_LIMIT,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') {
      options.apply = true;
    } else if (arg === '--org') {
      const value = argv[++i]?.trim();
      if (!value || value.startsWith('--')) {
        throw new Error('--org requires a non-empty organization id');
      }
      options.organizationId = value;
    } else if (arg === '--user') {
      const value = argv[++i]?.trim();
      if (!value || value.startsWith('--')) {
        throw new Error('--user requires a non-empty user id');
      }
      options.userId = value;
    } else if (arg === '--sample') {
      const raw = argv[++i];
      const parsed = Number(raw);
      if (!raw || !Number.isInteger(parsed) || parsed < 0 || parsed > 1000) {
        throw new Error('--sample must be an integer between 0 and 1000');
      }
      options.sampleLimit = parsed;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: backfill-enrolled-pending-applications.ts [--apply] [--org <id>] [--user <id>] [--sample <n>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

/**
 * Determine which independent staff-approval or active-training signals
 * qualify a PENDING application for backfill.
 *
 * Returns an empty list for soft-deleted users, non-enrolled applicants, and
 * unapproved Day-0 `/apply` stubs (`enrolledProgram` / `CourseEnrollment` with
 * `enrolledByAdminId = null`, `courseraEnrollmentApproved = false`, and zero
 * recorded training progress).
 */
export function classifyPendingApplication(
  row: PendingApplicationSnapshot,
): QualificationReason[] {
  if (row.user.deletedAt !== null) return [];

  const reasons: QualificationReason[] = [];
  if (row.user.courseraEnrollmentApproved === true) {
    reasons.push('coursera_approved');
  }
  if (row.user.courseEnrollments.some((ce) => ce.enrolledByAdminId !== null)) {
    reasons.push('admin_enrolled');
  }
  if (row.user.courseProgress.length > 0) {
    reasons.push('course_progress');
  }
  if (row.user.courseraCourseProgress.some((ccp) => ccp.isRemovedFromProgram === false)) {
    reasons.push('coursera_course_progress');
  }
  if (row.user.courseraBadgeProgress.length > 0) {
    reasons.push('coursera_badge_progress');
  }
  return reasons;
}

function hasUnapprovedDay0SignupStub(row: PendingApplicationSnapshot): boolean {
  return (
    row.user.courseEnrollments.length > 0 || Boolean(row.user.enrolledProgram?.trim())
  );
}

export function planEnrolledPendingApplicationBackfill(
  rows: readonly PendingApplicationSnapshot[],
): BackfillPlan {
  const plan: BackfillPlan = {
    scannedPending: rows.length,
    candidates: [],
    skippedUnapprovedDay0Signup: 0,
    skippedNonEnrolled: 0,
    skippedDeletedUser: 0,
    byReason: emptyReasonCounts(),
  };

  for (const row of rows) {
    if (row.user.deletedAt !== null) {
      plan.skippedDeletedUser += 1;
      continue;
    }
    const reasons = classifyPendingApplication(row);
    if (reasons.length === 0) {
      if (hasUnapprovedDay0SignupStub(row)) {
        plan.skippedUnapprovedDay0Signup += 1;
      } else {
        plan.skippedNonEnrolled += 1;
      }
      continue;
    }

    for (const reason of reasons) {
      plan.byReason[reason] += 1;
    }

    const programSlug =
      row.user.courseEnrollments[0]?.programSlug?.trim() ||
      row.user.enrolledProgram?.trim() ||
      null;

    plan.candidates.push({
      applicationId: row.id,
      userId: row.userId,
      organizationId: row.user.organizationId,
      programSlug,
      submittedAt: (row.submittedAt ?? row.createdAt).toISOString(),
      reasons,
    });
  }

  return plan;
}

/**
 * Atomic WHERE predicate reused during `--apply` so a concurrent staff decision
 * (`DENIED` / `NEEDS_INFO`), user soft-delete, or approval revocation between
 * scan and write prevents the row from being flipped. Matches the exact same
 * independent staff-approval / active-training criteria as
 * `classifyPendingApplication`.
 */
export function buildAtomicApproveWhere(
  batchIds: readonly string[],
  options: Pick<BackfillOptions, 'organizationId'>,
): Prisma.ApplicationWhereInput {
  return {
    id: { in: [...batchIds] },
    status: ApplicationStatus.PENDING,
    user: {
      ...MEMBER_ONLY_WHERE,
      deletedAt: null,
      ...(options.organizationId ? { organizationId: options.organizationId } : {}),
      OR: [
        { courseraEnrollmentApproved: true },
        { courseEnrollments: { some: { enrolledByAdminId: { not: null } } } },
        { courseProgress: { some: {} } },
        { courseraCourseProgress: { some: { isRemovedFromProgram: false } } },
        { courseraBadgeProgress: { some: {} } },
      ],
    },
  };
}

export async function runEnrolledPendingApplicationBackfill(
  prisma: BackfillDbClient,
  options: BackfillOptions,
  log: (line: string) => void = () => {},
): Promise<BackfillSummary> {
  const allCandidates: BackfillCandidate[] = [];
  const byReason = emptyReasonCounts();
  let scannedPending = 0;
  let skippedUnapprovedDay0Signup = 0;
  let skippedNonEnrolled = 0;
  let skippedDeletedUser = 0;

  let cursor: string | null = null;
  for (;;) {
    const rows = await prisma.application.findMany({
      take: BATCH_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      where: {
        status: ApplicationStatus.PENDING,
        ...(options.userId ? { userId: options.userId } : {}),
        user: {
          ...MEMBER_ONLY_WHERE,
          deletedAt: null,
          ...(options.organizationId ? { organizationId: options.organizationId } : {}),
        },
      },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        userId: true,
        submittedAt: true,
        createdAt: true,
        user: {
          select: {
            organizationId: true,
            deletedAt: true,
            enrolledProgram: true,
            courseraEnrollmentApproved: true,
            courseEnrollments: {
              orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
              select: { programSlug: true, enrolledByAdminId: true },
            },
            courseProgress: {
              select: { id: true },
              take: 1,
            },
            courseraCourseProgress: {
              where: { isRemovedFromProgram: false },
              select: { id: true, isRemovedFromProgram: true },
              take: 1,
            },
            courseraBadgeProgress: {
              select: { id: true },
              take: 1,
            },
          },
        },
      },
    });
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id;

    const batchPlan = planEnrolledPendingApplicationBackfill(rows);
    scannedPending += batchPlan.scannedPending;
    skippedUnapprovedDay0Signup += batchPlan.skippedUnapprovedDay0Signup;
    skippedNonEnrolled += batchPlan.skippedNonEnrolled;
    skippedDeletedUser += batchPlan.skippedDeletedUser;
    for (const reason of Object.keys(byReason) as QualificationReason[]) {
      byReason[reason] += batchPlan.byReason[reason];
    }
    allCandidates.push(...batchPlan.candidates);

    if (rows.length < BATCH_SIZE) break;
  }

  const sampleCandidates = allCandidates.slice(0, options.sampleLimit);

  let updated = 0;
  let skippedConcurrent = 0;
  let auditLogsWritten = 0;

  if (options.apply && allCandidates.length > 0) {
    for (let offset = 0; offset < allCandidates.length; offset += BATCH_SIZE) {
      const batch = allCandidates.slice(offset, offset + BATCH_SIZE);
      const batchIndex = Math.floor(offset / BATCH_SIZE) + 1;
      const batchIds = batch.map((candidate) => candidate.applicationId);
      const batchByReason = emptyReasonCounts();
      for (const candidate of batch) {
        for (const reason of candidate.reasons) {
          batchByReason[reason] += 1;
        }
      }

      const batchOutcome = await prisma.$transaction(async (tx) => {
        const result = await tx.application.updateMany({
          where: buildAtomicApproveWhere(batchIds, options),
          data: { status: ApplicationStatus.APPROVED },
        });
        if (result.count > 0) {
          await tx.auditLog.create({
            data: {
              actorUserId: null,
              actorEmailSnapshot: null,
              actorRoleSnapshot: 'system_backfill',
              action: BACKFILL_ACTION,
              targetType: 'application',
              targetId: null,
              metadata: {
                source: 'backfill-script',
                mode: 'apply',
                organizationId: options.organizationId,
                userId: options.userId,
                batchIndex,
                attemptedCount: batch.length,
                updatedCount: result.count,
                sampleApplicationIds: batch
                  .slice(0, DEFAULT_SAMPLE_LIMIT)
                  .map((candidate) => candidate.applicationId),
                byReason: batchByReason,
              },
            },
          });
        }
        return result.count;
      });

      updated += batchOutcome;
      if (batchOutcome > 0) auditLogsWritten += 1;
      if (batchOutcome < batch.length) {
        skippedConcurrent += batch.length - batchOutcome;
      }
      log(
        `  batch ${batchIndex}: updated ${batchOutcome}/${batch.length} qualified pending application(s).`,
      );
    }
  }

  return {
    mode: options.apply ? 'apply' : 'dry-run',
    organizationId: options.organizationId,
    userId: options.userId,
    scannedPending,
    matched: allCandidates.length,
    skippedUnapprovedDay0Signup,
    skippedNonEnrolled,
    skippedDeletedUser,
    skippedConcurrent,
    updated,
    auditLogsWritten,
    byReason,
    sampleCandidates,
  };
}

async function main(): Promise<void> {
  const options = parseBackfillArgs(process.argv.slice(2));
  const prisma = new PrismaClient();

  console.log(
    `${options.apply ? 'APPLY' : 'DRY RUN'}: backfill staff-approved / active-training pending applications` +
      (options.organizationId ? ` (org ${options.organizationId})` : ' (all tenants)') +
      (options.userId ? ` (user ${options.userId})` : ''),
  );

  let summary: BackfillSummary;
  try {
    summary = await runEnrolledPendingApplicationBackfill(
      prisma as unknown as BackfillDbClient,
      options,
      (line) => console.log(line),
    );
  } finally {
    await prisma.$disconnect();
  }

  console.log(`  scanned pending (active members):         ${summary.scannedPending}`);
  console.log(`  excluded unapproved Day-0 /apply stubs:   ${summary.skippedUnapprovedDay0Signup}`);
  console.log(`  excluded non-enrolled pending:            ${summary.skippedNonEnrolled}`);
  if (summary.skippedDeletedUser > 0) {
    console.log(`  excluded soft-deleted users:              ${summary.skippedDeletedUser}`);
  }
  console.log(`  matched (approved / active training):     ${summary.matched}`);
  console.log(`    courseraEnrollmentApproved:             ${summary.byReason.coursera_approved}`);
  console.log(`    admin-enrolled (enrolledByAdminId):     ${summary.byReason.admin_enrolled}`);
  console.log(`    CourseProgress rows:                    ${summary.byReason.course_progress}`);
  console.log(`    CourseraCourseProgress (active):        ${summary.byReason.coursera_course_progress}`);
  console.log(`    CourseraBadgeProgress rows:             ${summary.byReason.coursera_badge_progress}`);

  if (summary.sampleCandidates.length > 0) {
    console.log(`  sample candidate id(s) (first ${summary.sampleCandidates.length} of ${summary.matched}):`);
    for (const candidate of summary.sampleCandidates) {
      console.log(
        `    app=${candidate.applicationId} user=${candidate.userId}` +
          ` program=${candidate.programSlug ?? 'none'}` +
          ` submitted=${candidate.submittedAt ?? 'unknown'}` +
          ` reasons=[${candidate.reasons.join(', ')}]`,
      );
    }
  }

  if (!options.apply) {
    console.log('No rows written. Re-run with --apply to approve matched applications.');
    return;
  }

  console.log(
    JSON.stringify({
      mode: summary.mode,
      scannedPending: summary.scannedPending,
      matched: summary.matched,
      updated: summary.updated,
      skippedUnapprovedDay0Signup: summary.skippedUnapprovedDay0Signup,
      skippedNonEnrolled: summary.skippedNonEnrolled,
      skippedConcurrent: summary.skippedConcurrent,
      auditLogsWritten: summary.auditLogsWritten,
      byReason: summary.byReason,
    }),
  );
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  return Boolean(entry && pathToFileURL(path.resolve(entry)).href === import.meta.url);
}

if (isDirectInvocation()) {
  main().catch((error) => {
    console.error(
      error instanceof Error
        ? error.message
        : 'enrolled-but-pending applications backfill failed',
    );
    process.exitCode = 1;
  });
}
