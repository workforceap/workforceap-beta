import test from 'node:test';
import assert from 'node:assert/strict';

import { ApplicationStatus, type Prisma } from '@prisma/client';

import {
  BACKFILL_ACTION,
  DEFAULT_SAMPLE_LIMIT,
  classifyPendingApplication,
  parseBackfillArgs,
  planEnrolledPendingApplicationBackfill,
  runEnrolledPendingApplicationBackfill,
  type BackfillDbClient,
  type BackfillTxClient,
  type PendingApplicationSnapshot,
} from './backfill-enrolled-pending-applications';

type FakeAppRow = PendingApplicationSnapshot & {
  status: ApplicationStatus;
};

type FakeAuditEntry = Prisma.AuditLogCreateArgs['data'];

function makeRow(overrides: Partial<FakeAppRow> & { id: string; userId: string }): FakeAppRow {
  const { user, ...rest } = overrides;
  return {
    status: ApplicationStatus.PENDING,
    submittedAt: new Date('2026-10-01T12:00:00.000Z'),
    createdAt: new Date('2026-10-01T12:00:00.000Z'),
    ...rest,
    user: {
      organizationId: 'org-1',
      deletedAt: null,
      enrolledProgram: null,
      courseraEnrollmentApproved: false,
      courseEnrollments: [],
      ...user,
    },
  };
}

/**
 * Stateful in-memory fake implementing the subset of Prisma queries used by
 * `runEnrolledPendingApplicationBackfill`, including status/deleted/enrollment
 * re-checks in `updateMany` so dry-run, apply, idempotency, and concurrent
 * state-change races are tested end-to-end.
 */
function createFakeDb(initialRows: FakeAppRow[], hooks?: { beforeUpdateMany?: (rows: FakeAppRow[]) => void }) {
  const rows = initialRows.map((row) => ({
    ...row,
    user: { ...row.user, courseEnrollments: [...row.user.courseEnrollments] },
  }));
  const auditLogs: FakeAuditEntry[] = [];
  let transactionCalls = 0;
  let updateManyCalls = 0;

  const matchesUserEnrolled = (row: FakeAppRow): boolean =>
    row.user.courseEnrollments.length > 0 ||
    row.user.courseraEnrollmentApproved === true ||
    Boolean(row.user.enrolledProgram && row.user.enrolledProgram.length > 0);

  const tx: BackfillTxClient = {
    application: {
      async updateMany(args) {
        updateManyCalls += 1;
        hooks?.beforeUpdateMany?.(rows);
        const where = args.where ?? {};
        const ids =
          where.id && typeof where.id === 'object' && 'in' in where.id && Array.isArray(where.id.in)
            ? new Set(where.id.in as string[])
            : null;
        const userWhere = where.user as { organizationId?: string } | undefined;
        let count = 0;
        for (const row of rows) {
          if (ids && !ids.has(row.id)) continue;
          if (where.status && row.status !== where.status) continue;
          if (row.user.deletedAt !== null) continue;
          if (userWhere?.organizationId && row.user.organizationId !== userWhere.organizationId) continue;
          if (!matchesUserEnrolled(row)) continue;
          row.status = args.data.status as ApplicationStatus;
          count += 1;
        }
        return { count };
      },
    },
    auditLog: {
      async create(args) {
        auditLogs.push(args.data);
        return { id: `audit-${auditLogs.length}` };
      },
    },
  };

  const db: BackfillDbClient = {
    application: {
      async findMany(args) {
        const where = args.where ?? {};
        const userWhere = where.user as { organizationId?: string } | undefined;
        let filtered = rows
          .filter((row) => {
            if (where.status && row.status !== where.status) return false;
            if (where.userId && row.userId !== where.userId) return false;
            if (row.user.deletedAt !== null) return false;
            if (userWhere?.organizationId && row.user.organizationId !== userWhere.organizationId) {
              return false;
            }
            return true;
          })
          .sort((a, b) => a.id.localeCompare(b.id));

        if (args.cursor && 'id' in args.cursor && args.cursor.id) {
          const idx = filtered.findIndex((row) => row.id === args.cursor?.id);
          filtered = idx >= 0 ? filtered.slice(idx + (args.skip ?? 0)) : [];
        }
        const take = args.take ?? filtered.length;
        return filtered.slice(0, take).map((row) => ({
          id: row.id,
          userId: row.userId,
          submittedAt: row.submittedAt,
          createdAt: row.createdAt,
          user: { ...row.user, courseEnrollments: [...row.user.courseEnrollments] },
        }));
      },
    },
    async $transaction(fn) {
      transactionCalls += 1;
      return fn(tx);
    },
  };

  return {
    db,
    rows,
    auditLogs,
    stats: () => ({ transactionCalls, updateManyCalls }),
  };
}

test('parseBackfillArgs defaults strictly to dry-run and validates flags', () => {
  assert.deepEqual(parseBackfillArgs([]), {
    apply: false,
    organizationId: null,
    userId: null,
    sampleLimit: DEFAULT_SAMPLE_LIMIT,
  });

  assert.deepEqual(
    parseBackfillArgs(['--apply', '--org', 'org-1', '--user', 'u-1', '--sample', '5']),
    {
      apply: true,
      organizationId: 'org-1',
      userId: 'u-1',
      sampleLimit: 5,
    },
  );

  assert.throws(() => parseBackfillArgs(['--bogus']), /Unknown argument/);
  assert.throws(() => parseBackfillArgs(['--org']), /--org requires/);
  assert.throws(() => parseBackfillArgs(['--user', '--apply']), /--user requires/);
  assert.throws(() => parseBackfillArgs(['--sample', '-1']), /--sample must be/);
});

test('planner classifies enrolled candidates and excludes non-enrolled or deleted rows', () => {
  const rows: PendingApplicationSnapshot[] = [
    makeRow({
      id: 'app-ce',
      userId: 'u-ce',
      user: {
        organizationId: 'org-1',
        deletedAt: null,
        enrolledProgram: 'project-management-professional-certificate-microsoft',
        courseraEnrollmentApproved: false,
        courseEnrollments: [{ programSlug: 'project-management-professional-certificate-microsoft' }],
      },
    }),
    makeRow({
      id: 'app-approved-flag',
      userId: 'u-approved-flag',
      user: {
        organizationId: 'org-1',
        deletedAt: null,
        enrolledProgram: null,
        courseraEnrollmentApproved: true,
        courseEnrollments: [],
      },
    }),
    makeRow({
      id: 'app-legacy',
      userId: 'u-legacy',
      user: {
        organizationId: 'org-1',
        deletedAt: null,
        enrolledProgram: 'it-support-professional-certificate-ibm',
        courseraEnrollmentApproved: false,
        courseEnrollments: [],
      },
    }),
    makeRow({
      id: 'app-non-enrolled',
      userId: 'u-non-enrolled',
    }),
    makeRow({
      id: 'app-blank-program',
      userId: 'u-blank-program',
      user: {
        organizationId: 'org-1',
        deletedAt: null,
        enrolledProgram: '   ',
        courseraEnrollmentApproved: false,
        courseEnrollments: [],
      },
    }),
    makeRow({
      id: 'app-deleted-user',
      userId: 'u-deleted',
      user: {
        organizationId: 'org-1',
        deletedAt: new Date('2026-11-01T00:00:00.000Z'),
        enrolledProgram: 'it-support-professional-certificate-ibm',
        courseraEnrollmentApproved: true,
        courseEnrollments: [{ programSlug: 'it-support-professional-certificate-ibm' }],
      },
    }),
  ];

  assert.deepEqual(classifyPendingApplication(rows[3]), []);
  assert.deepEqual(classifyPendingApplication(rows[4]), []);
  assert.deepEqual(classifyPendingApplication(rows[5]), []);

  const plan = planEnrolledPendingApplicationBackfill(rows);
  assert.equal(plan.scannedPending, 6);
  assert.equal(plan.skippedNonEnrolled, 2);
  assert.equal(plan.skippedDeletedUser, 1);
  assert.deepEqual(
    plan.candidates.map((c) => c.applicationId),
    ['app-ce', 'app-approved-flag', 'app-legacy'],
  );
  assert.deepEqual(plan.byReason, {
    course_enrollment: 1,
    coursera_approved: 1,
    legacy_enrolled_program: 2,
  });
});

test('dry-run scans and reports exact counts and sample IDs without writing anything', async () => {
  const fake = createFakeDb([
    makeRow({
      id: 'app-1',
      userId: 'u-1',
      user: {
        organizationId: 'org-1',
        deletedAt: null,
        enrolledProgram: 'project-management-professional-certificate-microsoft',
        courseraEnrollmentApproved: false,
        courseEnrollments: [{ programSlug: 'project-management-professional-certificate-microsoft' }],
      },
    }),
    makeRow({
      id: 'app-2',
      userId: 'u-2',
      user: {
        organizationId: 'org-1',
        deletedAt: null,
        enrolledProgram: null,
        courseraEnrollmentApproved: true,
        courseEnrollments: [],
      },
    }),
    makeRow({
      id: 'app-3-non-enrolled',
      userId: 'u-3',
    }),
  ]);

  const summary = await runEnrolledPendingApplicationBackfill(fake.db, {
    apply: false,
    organizationId: null,
    userId: null,
    sampleLimit: 1,
  });

  assert.equal(summary.mode, 'dry-run');
  assert.equal(summary.scannedPending, 3);
  assert.equal(summary.matched, 2);
  assert.equal(summary.skippedNonEnrolled, 1);
  assert.equal(summary.updated, 0);
  assert.equal(summary.auditLogsWritten, 0);
  assert.equal(summary.sampleCandidates.length, 1);
  assert.equal(summary.sampleCandidates[0]?.applicationId, 'app-1');

  assert.deepEqual(fake.stats(), { transactionCalls: 0, updateManyCalls: 0 });
  assert.equal(fake.auditLogs.length, 0);
  assert.equal(fake.rows.every((r) => r.status === ApplicationStatus.PENDING), true);
});

test('apply flips only enrolled PENDING rows, logs AuditLog, excludes non-enrolled, and is idempotent', async () => {
  const fake = createFakeDb([
    makeRow({
      id: 'app-enrolled-1',
      userId: 'u-1',
      user: {
        organizationId: 'org-1',
        deletedAt: null,
        enrolledProgram: 'ai-practitioner-professional-certificate-aws',
        courseraEnrollmentApproved: true,
        courseEnrollments: [{ programSlug: 'ai-practitioner-professional-certificate-aws' }],
      },
    }),
    makeRow({
      id: 'app-enrolled-2',
      userId: 'u-2',
      user: {
        organizationId: 'org-1',
        deletedAt: null,
        enrolledProgram: 'digital-marketing-e-commerce-google',
        courseraEnrollmentApproved: false,
        courseEnrollments: [],
      },
    }),
    makeRow({
      id: 'app-non-enrolled-pending',
      userId: 'u-3',
    }),
    makeRow({
      id: 'app-denied-enrolled',
      userId: 'u-4',
      status: ApplicationStatus.DENIED,
      user: {
        organizationId: 'org-1',
        deletedAt: null,
        enrolledProgram: 'comptia-a-professional-certificate',
        courseraEnrollmentApproved: false,
        courseEnrollments: [{ programSlug: 'comptia-a-professional-certificate' }],
      },
    }),
    makeRow({
      id: 'app-needs-info-enrolled',
      userId: 'u-5',
      status: ApplicationStatus.NEEDS_INFO,
      user: {
        organizationId: 'org-1',
        deletedAt: null,
        enrolledProgram: 'comptia-a-professional-certificate',
        courseraEnrollmentApproved: false,
        courseEnrollments: [{ programSlug: 'comptia-a-professional-certificate' }],
      },
    }),
  ]);

  const firstRun = await runEnrolledPendingApplicationBackfill(fake.db, {
    apply: true,
    organizationId: null,
    userId: null,
    sampleLimit: 20,
  });

  assert.equal(firstRun.mode, 'apply');
  assert.equal(firstRun.scannedPending, 3);
  assert.equal(firstRun.matched, 2);
  assert.equal(firstRun.skippedNonEnrolled, 1);
  assert.equal(firstRun.updated, 2);
  assert.equal(firstRun.skippedConcurrent, 0);
  assert.equal(firstRun.auditLogsWritten, 1);

  const byId = new Map(fake.rows.map((r) => [r.id, r.status]));
  assert.equal(byId.get('app-enrolled-1'), ApplicationStatus.APPROVED);
  assert.equal(byId.get('app-enrolled-2'), ApplicationStatus.APPROVED);
  assert.equal(byId.get('app-non-enrolled-pending'), ApplicationStatus.PENDING);
  assert.equal(byId.get('app-denied-enrolled'), ApplicationStatus.DENIED);
  assert.equal(byId.get('app-needs-info-enrolled'), ApplicationStatus.NEEDS_INFO);

  assert.equal(fake.auditLogs.length, 1);
  assert.equal(fake.auditLogs[0]?.action, BACKFILL_ACTION);
  assert.equal(fake.auditLogs[0]?.targetType, 'application');
  assert.deepEqual(
    (fake.auditLogs[0]?.metadata as { updatedCount: number; sampleApplicationIds: string[] })
      .sampleApplicationIds,
    ['app-enrolled-1', 'app-enrolled-2'],
  );

  // Re-running --apply must be a complete no-op (strict idempotency).
  const secondRun = await runEnrolledPendingApplicationBackfill(fake.db, {
    apply: true,
    organizationId: null,
    userId: null,
    sampleLimit: 20,
  });

  assert.equal(secondRun.scannedPending, 1);
  assert.equal(secondRun.matched, 0);
  assert.equal(secondRun.skippedNonEnrolled, 1);
  assert.equal(secondRun.updated, 0);
  assert.equal(secondRun.auditLogsWritten, 0);
  assert.equal(fake.auditLogs.length, 1);
  assert.equal(fake.stats().transactionCalls, 1);
});

test('apply guards against concurrent status change between scan and updateMany', async () => {
  const fake = createFakeDb(
    [
      makeRow({
        id: 'app-ok',
        userId: 'u-1',
        user: {
          organizationId: 'org-1',
          deletedAt: null,
          enrolledProgram: 'it-support-professional-certificate-ibm',
          courseraEnrollmentApproved: true,
          courseEnrollments: [{ programSlug: 'it-support-professional-certificate-ibm' }],
        },
      }),
      makeRow({
        id: 'app-raced-denied',
        userId: 'u-2',
        user: {
          organizationId: 'org-1',
          deletedAt: null,
          enrolledProgram: 'it-support-professional-certificate-ibm',
          courseraEnrollmentApproved: true,
          courseEnrollments: [{ programSlug: 'it-support-professional-certificate-ibm' }],
        },
      }),
    ],
    {
      beforeUpdateMany(rows) {
        // Simulate staff denying app-raced-denied right after the scan finished.
        const raced = rows.find((r) => r.id === 'app-raced-denied');
        if (raced) raced.status = ApplicationStatus.DENIED;
      },
    },
  );

  const summary = await runEnrolledPendingApplicationBackfill(fake.db, {
    apply: true,
    organizationId: 'org-1',
    userId: null,
    sampleLimit: 20,
  });

  assert.equal(summary.matched, 2);
  assert.equal(summary.updated, 1);
  assert.equal(summary.skippedConcurrent, 1);
  assert.equal(summary.auditLogsWritten, 1);
  const byId = new Map(fake.rows.map((r) => [r.id, r.status]));
  assert.equal(byId.get('app-ok'), ApplicationStatus.APPROVED);
  assert.equal(byId.get('app-raced-denied'), ApplicationStatus.DENIED);
});
