import test from 'node:test';
import assert from 'node:assert/strict';

import { ApplicationStatus, type Prisma } from '@prisma/client';

import {
  BACKFILL_ACTION,
  DEFAULT_SAMPLE_LIMIT,
  buildAtomicApproveWhere,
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

function makeRow(
  overrides: Omit<Partial<FakeAppRow>, 'user'> & {
    id: string;
    userId: string;
    user?: Partial<PendingApplicationSnapshot['user']>;
  },
): FakeAppRow {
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
      courseProgress: [],
      courseraCourseProgress: [],
      courseraBadgeProgress: [],
      ...user,
    },
  };
}

/**
 * Stateful in-memory fake implementing the subset of Prisma queries used by
 * `runEnrolledPendingApplicationBackfill`, including status, soft-delete,
 * and staff-approval / active-training re-checks in `updateMany` so dry-run,
 * apply, idempotency, Day-0 exclusion, and concurrent state-change races are
 * tested end-to-end.
 */
function createFakeDb(
  initialRows: FakeAppRow[],
  hooks?: { beforeUpdateMany?: (rows: FakeAppRow[]) => void },
) {
  const rows = initialRows.map((row) => ({
    ...row,
    user: {
      ...row.user,
      courseEnrollments: [...row.user.courseEnrollments],
      courseProgress: [...row.user.courseProgress],
      courseraCourseProgress: [...row.user.courseraCourseProgress],
      courseraBadgeProgress: [...row.user.courseraBadgeProgress],
    },
  }));
  const auditLogs: FakeAuditEntry[] = [];
  let transactionCalls = 0;
  let updateManyCalls = 0;

  const matchesAtomicProofPredicate = (row: FakeAppRow): boolean =>
    row.user.courseraEnrollmentApproved === true ||
    row.user.courseEnrollments.some((ce) => ce.enrolledByAdminId !== null) ||
    row.user.courseProgress.length > 0 ||
    row.user.courseraCourseProgress.some((ccp) => ccp.isRemovedFromProgram === false) ||
    row.user.courseraBadgeProgress.length > 0;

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
          if (userWhere?.organizationId && row.user.organizationId !== userWhere.organizationId) {
            continue;
          }
          if (!matchesAtomicProofPredicate(row)) continue;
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
          user: {
            ...row.user,
            courseEnrollments: [...row.user.courseEnrollments],
            courseProgress: row.user.courseProgress.slice(0, 1),
            courseraCourseProgress: row.user.courseraCourseProgress
              .filter((ccp) => ccp.isRemovedFromProgram === false)
              .slice(0, 1),
            courseraBadgeProgress: row.user.courseraBadgeProgress.slice(0, 1),
          },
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

test('planner qualifies only independent proof of staff approval or active training and excludes Day-0 /apply stubs', () => {
  const rows: PendingApplicationSnapshot[] = [
    // Qualifies: staff-approved Coursera seat
    makeRow({
      id: 'app-approved-flag',
      userId: 'u-approved-flag',
      user: { courseraEnrollmentApproved: true },
    }),
    // Qualifies: staff-assigned enrollment (even on secondary enrollment row)
    makeRow({
      id: 'app-admin-enrolled',
      userId: 'u-admin-enrolled',
      user: {
        enrolledProgram: 'project-management-professional-certificate-microsoft',
        courseEnrollments: [
          { programSlug: 'project-management-professional-certificate-microsoft', enrolledByAdminId: null },
          { programSlug: 'it-support-professional-certificate-ibm', enrolledByAdminId: 'admin-1' },
        ],
      },
    }),
    // Qualifies: recorded CourseProgress
    makeRow({
      id: 'app-course-progress',
      userId: 'u-course-progress',
      user: {
        enrolledProgram: 'ai-practitioner-professional-certificate-aws',
        courseProgress: [{ id: 'cp-1' }],
      },
    }),
    // Qualifies: active (non-removed) CourseraCourseProgress
    makeRow({
      id: 'app-coursera-progress',
      userId: 'u-coursera-progress',
      user: {
        courseraCourseProgress: [{ id: 'ccp-1', isRemovedFromProgram: false }],
      },
    }),
    // Qualifies: CourseraBadgeProgress
    makeRow({
      id: 'app-badge-progress',
      userId: 'u-badge-progress',
      user: {
        courseraBadgeProgress: [{ id: 'cbp-1' }],
      },
    }),
    // EXCLUDED: fresh unreviewed Day-0 /apply signup stub (enrolledProgram + CourseEnrollment with enrolledByAdminId=null, no approval, no progress)
    makeRow({
      id: 'app-day0-apply-stub',
      userId: 'u-day0',
      user: {
        enrolledProgram: 'project-management-professional-certificate-microsoft',
        courseraEnrollmentApproved: false,
        courseEnrollments: [
          { programSlug: 'project-management-professional-certificate-microsoft', enrolledByAdminId: null },
        ],
      },
    }),
    // EXCLUDED: Day-0 stub whose only CourseraCourseProgress row was removed from program
    makeRow({
      id: 'app-removed-coursera-only',
      userId: 'u-removed',
      user: {
        enrolledProgram: 'digital-marketing-e-commerce-google',
        courseraCourseProgress: [{ id: 'ccp-removed', isRemovedFromProgram: true }],
      },
    }),
    // EXCLUDED: non-enrolled pending applicant
    makeRow({
      id: 'app-non-enrolled',
      userId: 'u-non-enrolled',
    }),
    // EXCLUDED: whitespace-only legacy enrolledProgram with no proof
    makeRow({
      id: 'app-blank-program',
      userId: 'u-blank-program',
      user: { enrolledProgram: '   ' },
    }),
    // EXCLUDED: soft-deleted user even if previously approved
    makeRow({
      id: 'app-deleted-user',
      userId: 'u-deleted',
      user: {
        deletedAt: new Date('2026-11-01T00:00:00.000Z'),
        courseraEnrollmentApproved: true,
        courseProgress: [{ id: 'cp-del' }],
      },
    }),
  ];

  assert.deepEqual(classifyPendingApplication(rows[5]), []);
  assert.deepEqual(classifyPendingApplication(rows[6]), []);
  assert.deepEqual(classifyPendingApplication(rows[7]), []);
  assert.deepEqual(classifyPendingApplication(rows[8]), []);
  assert.deepEqual(classifyPendingApplication(rows[9]), []);

  const plan = planEnrolledPendingApplicationBackfill(rows);
  assert.equal(plan.scannedPending, 10);
  assert.equal(plan.skippedUnapprovedDay0Signup, 2);
  assert.equal(plan.skippedNonEnrolled, 2);
  assert.equal(plan.skippedDeletedUser, 1);
  assert.deepEqual(
    plan.candidates.map((c) => c.applicationId),
    [
      'app-approved-flag',
      'app-admin-enrolled',
      'app-course-progress',
      'app-coursera-progress',
      'app-badge-progress',
    ],
  );
  assert.deepEqual(plan.byReason, {
    coursera_approved: 1,
    admin_enrolled: 1,
    course_progress: 1,
    coursera_course_progress: 1,
    coursera_badge_progress: 1,
  });

  // Verify buildAtomicApproveWhere does NOT match bare enrolledProgram or bare CourseEnrollment.
  const atomicWhere = buildAtomicApproveWhere(['app-1'], { organizationId: 'org-1' });
  const serializedWhere = JSON.stringify(atomicWhere);
  assert.doesNotMatch(serializedWhere, /enrolledProgram/);
  assert.match(serializedWhere, /enrolledByAdminId/);
  assert.match(serializedWhere, /isRemovedFromProgram/);
});

test('dry-run scans and reports exact counts and sample IDs without writing anything', async () => {
  const fake = createFakeDb([
    makeRow({
      id: 'app-1',
      userId: 'u-1',
      user: {
        enrolledProgram: 'project-management-professional-certificate-microsoft',
        courseraEnrollmentApproved: true,
        courseEnrollments: [
          { programSlug: 'project-management-professional-certificate-microsoft', enrolledByAdminId: null },
        ],
      },
    }),
    makeRow({
      id: 'app-2',
      userId: 'u-2',
      user: {
        enrolledProgram: 'it-support-professional-certificate-ibm',
        courseProgress: [{ id: 'cp-2' }],
      },
    }),
    makeRow({
      id: 'app-3-day0-stub',
      userId: 'u-3',
      user: {
        enrolledProgram: 'project-management-professional-certificate-microsoft',
        courseraEnrollmentApproved: false,
        courseEnrollments: [
          { programSlug: 'project-management-professional-certificate-microsoft', enrolledByAdminId: null },
        ],
      },
    }),
    makeRow({
      id: 'app-4-non-enrolled',
      userId: 'u-4',
    }),
  ]);

  const summary = await runEnrolledPendingApplicationBackfill(fake.db, {
    apply: false,
    organizationId: null,
    userId: null,
    sampleLimit: 1,
  });

  assert.equal(summary.mode, 'dry-run');
  assert.equal(summary.scannedPending, 4);
  assert.equal(summary.matched, 2);
  assert.equal(summary.skippedUnapprovedDay0Signup, 1);
  assert.equal(summary.skippedNonEnrolled, 1);
  assert.equal(summary.updated, 0);
  assert.equal(summary.auditLogsWritten, 0);
  assert.equal(summary.sampleCandidates.length, 1);
  assert.equal(summary.sampleCandidates[0]?.applicationId, 'app-1');

  assert.deepEqual(fake.stats(), { transactionCalls: 0, updateManyCalls: 0 });
  assert.equal(fake.auditLogs.length, 0);
  assert.equal(fake.rows.every((r) => r.status === ApplicationStatus.PENDING), true);
});

test('apply approves only verified approved/active-training PENDING rows, leaves Day-0 stubs & non-enrolled PENDING, logs AuditLog, and is idempotent', async () => {
  const fake = createFakeDb([
    makeRow({
      id: 'app-1-approved-seat',
      userId: 'u-1',
      user: {
        enrolledProgram: 'ai-practitioner-professional-certificate-aws',
        courseraEnrollmentApproved: true,
        courseEnrollments: [
          { programSlug: 'ai-practitioner-professional-certificate-aws', enrolledByAdminId: null },
        ],
      },
    }),
    makeRow({
      id: 'app-2-admin-enrolled',
      userId: 'u-2',
      user: {
        enrolledProgram: 'digital-marketing-e-commerce-google',
        courseEnrollments: [
          { programSlug: 'digital-marketing-e-commerce-google', enrolledByAdminId: 'admin-42' },
        ],
      },
    }),
    makeRow({
      id: 'app-3-active-coursera',
      userId: 'u-3',
      user: {
        enrolledProgram: 'comptia-a-professional-certificate',
        courseraCourseProgress: [{ id: 'ccp-3', isRemovedFromProgram: false }],
      },
    }),
    makeRow({
      id: 'app-4-badge-progress',
      userId: 'u-4',
      user: {
        courseraBadgeProgress: [{ id: 'cbp-4' }],
      },
    }),
    // Fresh Day-0 /apply applicant: MUST stay PENDING!
    makeRow({
      id: 'app-5-day0-unreviewed',
      userId: 'u-5',
      user: {
        enrolledProgram: 'project-management-professional-certificate-microsoft',
        courseraEnrollmentApproved: false,
        courseEnrollments: [
          { programSlug: 'project-management-professional-certificate-microsoft', enrolledByAdminId: null },
        ],
      },
    }),
    // Non-enrolled pending applicant: MUST stay PENDING!
    makeRow({
      id: 'app-6-non-enrolled',
      userId: 'u-6',
    }),
    // Already decided rows: MUST stay unchanged!
    makeRow({
      id: 'app-7-denied',
      userId: 'u-7',
      status: ApplicationStatus.DENIED,
      user: { courseraEnrollmentApproved: true },
    }),
    makeRow({
      id: 'app-8-needs-info',
      userId: 'u-8',
      status: ApplicationStatus.NEEDS_INFO,
      user: { courseProgress: [{ id: 'cp-8' }] },
    }),
  ]);

  const firstRun = await runEnrolledPendingApplicationBackfill(fake.db, {
    apply: true,
    organizationId: null,
    userId: null,
    sampleLimit: 20,
  });

  assert.equal(firstRun.mode, 'apply');
  assert.equal(firstRun.scannedPending, 6);
  assert.equal(firstRun.matched, 4);
  assert.equal(firstRun.skippedUnapprovedDay0Signup, 1);
  assert.equal(firstRun.skippedNonEnrolled, 1);
  assert.equal(firstRun.updated, 4);
  assert.equal(firstRun.skippedConcurrent, 0);
  assert.equal(firstRun.auditLogsWritten, 1);

  const byId = new Map(fake.rows.map((r) => [r.id, r.status]));
  assert.equal(byId.get('app-1-approved-seat'), ApplicationStatus.APPROVED);
  assert.equal(byId.get('app-2-admin-enrolled'), ApplicationStatus.APPROVED);
  assert.equal(byId.get('app-3-active-coursera'), ApplicationStatus.APPROVED);
  assert.equal(byId.get('app-4-badge-progress'), ApplicationStatus.APPROVED);
  assert.equal(byId.get('app-5-day0-unreviewed'), ApplicationStatus.PENDING);
  assert.equal(byId.get('app-6-non-enrolled'), ApplicationStatus.PENDING);
  assert.equal(byId.get('app-7-denied'), ApplicationStatus.DENIED);
  assert.equal(byId.get('app-8-needs-info'), ApplicationStatus.NEEDS_INFO);

  assert.equal(fake.auditLogs.length, 1);
  assert.equal(fake.auditLogs[0]?.action, BACKFILL_ACTION);
  assert.equal(fake.auditLogs[0]?.targetType, 'application');
  assert.deepEqual(
    (fake.auditLogs[0]?.metadata as { updatedCount: number; sampleApplicationIds: string[] })
      .sampleApplicationIds,
    ['app-1-approved-seat', 'app-2-admin-enrolled', 'app-3-active-coursera', 'app-4-badge-progress'],
  );

  // Re-running --apply must be a complete no-op (strict idempotency).
  const secondRun = await runEnrolledPendingApplicationBackfill(fake.db, {
    apply: true,
    organizationId: null,
    userId: null,
    sampleLimit: 20,
  });

  assert.equal(secondRun.scannedPending, 2);
  assert.equal(secondRun.matched, 0);
  assert.equal(secondRun.skippedUnapprovedDay0Signup, 1);
  assert.equal(secondRun.skippedNonEnrolled, 1);
  assert.equal(secondRun.updated, 0);
  assert.equal(secondRun.auditLogsWritten, 0);
  assert.equal(fake.auditLogs.length, 1);
  assert.equal(fake.stats().transactionCalls, 1);
});

test('apply guards against concurrent denial and concurrent approval revocation between scan and updateMany', async () => {
  const fake = createFakeDb(
    [
      makeRow({
        id: 'app-1-ok',
        userId: 'u-1',
        user: { courseraEnrollmentApproved: true },
      }),
      makeRow({
        id: 'app-2-raced-denied',
        userId: 'u-2',
        user: { courseraEnrollmentApproved: true },
      }),
      makeRow({
        id: 'app-3-raced-revoked',
        userId: 'u-3',
        user: { courseraEnrollmentApproved: true },
      }),
    ],
    {
      beforeUpdateMany(rows) {
        const denied = rows.find((r) => r.id === 'app-2-raced-denied');
        if (denied) denied.status = ApplicationStatus.DENIED;
        const revoked = rows.find((r) => r.id === 'app-3-raced-revoked');
        if (revoked) revoked.user.courseraEnrollmentApproved = false;
      },
    },
  );

  const summary = await runEnrolledPendingApplicationBackfill(fake.db, {
    apply: true,
    organizationId: 'org-1',
    userId: null,
    sampleLimit: 20,
  });

  assert.equal(summary.matched, 3);
  assert.equal(summary.updated, 1);
  assert.equal(summary.skippedConcurrent, 2);
  assert.equal(summary.auditLogsWritten, 1);
  const byId = new Map(fake.rows.map((r) => [r.id, r.status]));
  assert.equal(byId.get('app-1-ok'), ApplicationStatus.APPROVED);
  assert.equal(byId.get('app-2-raced-denied'), ApplicationStatus.DENIED);
  assert.equal(byId.get('app-3-raced-revoked'), ApplicationStatus.PENDING);
});
