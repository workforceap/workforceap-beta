import { afterEach, describe, it, expect, vi } from 'vitest';
import { buildMergePreview, checkMergeConflicts, executeMemberMerge } from './memberMerge';
import { MEMBER_MERGE_PREVIEW_ONLY, MEMBER_MERGE_REPOINT_PLAN } from './memberMergeRepointPlan';
import type { Prisma } from '@prisma/client';

function makeMockUser(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'user-1',
    email: 'a@example.com',
    fullName: 'Alice',
    organizationId: 'org-1',
    _count: { subgroupLeaderRows: 0, subgroupsLed: 0, chaptersLed: 0 },
    phone: null,
    enrolledProgram: null,
    assessmentCompleted: false,
    assessmentAttemptCount: 0,
    assessmentRetakeRequestedAt: null,
    assessmentHistory: [],
    deletedAt: null,
    assessmentCompletedAt: null,
    assessmentScore: null,
    assessmentScorePct: null,
    programInterest: null,
    enrolledAt: null,
    interviewEligible: false,
    interviewRequestedAt: null,
    interviewCompletedAt: null,
    onboardingCompletedAt: null,
    workspaceEmail: null,
    wioaQualificationJson: null,
    careerRecommendationJson: null,
    assessmentAnswers: null,
    coursesCompleted: null,
    courseraEnrollmentApproved: false,
    courseraEnrollmentApprovedAt: null,
    courseraEnrollmentApprovedById: null,
    wioaReviewStatus: null,
    wioaReviewedAt: null,
    wioaReviewedByUserId: null,
    wioaReviewNotes: null,
    pipelineBoardStage: null,
    programChangedAt: null,
    onboardingPortal: null,
    tourCompletedAt: null,
    workspaceEmailProvisioned: false,
    needsComputerSupportFollowUp: false,
    staleTrainingDetectedAt: null,
    lastCourseraAutoSyncAt: null,
    lastLoginAt: null,
    ...overrides,
  };
}

/** Rows a test wants a model to hold, keyed by delegate name. */
type MockRows = Record<string, Array<Record<string, unknown>>>;

/**
 * A count/findMany/updateMany delegate per planned relation, driven by `rows`.
 * `updateMany` honours the `NOT` exclusion list the collision planner builds,
 * so a unit test sees the same arithmetic production does.
 */
function planDelegates(rows: MockRows) {
  const delegates: Record<string, unknown> = {};
  for (const spec of [...MEMBER_MERGE_REPOINT_PLAN, ...MEMBER_MERGE_PREVIEW_ONLY]) {
    // One delegate per MODEL, and two specs can share a model
    // (pointsTransaction.userId and .awardedBy), so the filter reads the
    // `where` it is given rather than closing over a single column.
    if (delegates[spec.model]) continue;
    const all = () => rows[spec.model] ?? [];
    const matching = (where: Record<string, unknown>) =>
      all().filter((row) =>
        Object.entries(where).every(([column, value]) => column === 'NOT' || row[column] === value),
      );
    delegates[spec.model] = {
      count: async ({ where }: { where: Record<string, unknown> }) => matching(where).length,
      findMany: async ({ where }: { where: Record<string, unknown> }) => matching(where),
      update: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const target = all().find((row) => row.id === where.id);
        if (target) Object.assign(target, data);
        return target ?? {};
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const excluded = (where.NOT as Array<Record<string, unknown>> | undefined) ?? [];
        const moving = matching(where).filter(
          (row) => !excluded.some((tuple) => Object.entries(tuple).every(([key, value]) => row[key] === value)),
        );
        for (const row of moving) Object.assign(row, data);
        return { count: moving.length };
      },
    };
  }
  return delegates as Record<string, { count: (args: never) => Promise<number> }>;
}

function makeMockTx(options: {
  rows?: MockRows;
  memberPointsRow?: { totalPoints: number } | null;
  agreementSchema?: { submissions: boolean; locks: boolean; isolation?: string };
  agreementOwners?: string[];
  profiles?: Record<string, Record<string, unknown>>;
} = {}) {
  const rows: MockRows = options.rows ?? {};
  const memberPointsRow = options.memberPointsRow ?? null;
  const profiles: Record<string, Record<string, unknown>> = { ...(options.profiles ?? {}) };
  const calls: string[] = [];

  function logCall(name: string, args: unknown) {
    calls.push(`${name}(${JSON.stringify(args)})`);
  }

  const generated = planDelegates(rows);

  return {
    // Delegates are generated from the repoint plan rather than listed by
    // hand: the old hand-written copy is exactly the kind of second list that
    // let the two broken column names survive. `rows` lets a test give a
    // model real data to collide on. Specials below override these.
    ...generated,
    wioaReviewSnapshot: {
      ...generated.wioaReviewSnapshot,
      findFirst: async () => null,
    },
    memberLabDraft: {
      findFirst: async ({ where }: { where: { organizationId: string; userId: string } }) =>
        rows.memberLabDraft?.find((row) => row.organizationId === where.organizationId && row.userId === where.userId) ?? null,
    },
    trainingBillingPacket: {
      findFirst: async ({ where }: { where: { organizationId: string; memberId: string } }) =>
        rows.trainingBillingPacket?.find((row) => row.organizationId === where.organizationId && row.memberId === where.memberId) ?? null,
    },
    pointsTransaction: {
      ...generated.pointsTransaction,
      aggregate: async ({ where }: { where: Record<string, unknown> }) => {
        const owned = (rows.pointsTransaction ?? []).filter((row) => row.userId === where.userId);
        return { _sum: { points: owned.reduce((sum, row) => sum + Number(row.points ?? 0), 0) } };
      },
    },
    emailSendLog: { ...generated.emailSendLog, count: async () => 0 },
    calls,
    $queryRaw: async (query: Prisma.Sql) => {
      const sql = query.sql;
      logCall('$queryRaw', sql);
      if (sql.includes("to_regclass('public.enrollment_agreement_submissions')")) {
        return [{ isolation: 'read committed', submissions: false, locks: false, ...options.agreementSchema }];
      }
      if (sql.includes('FROM enrollment_agreement_submissions')) {
        return (options.agreementOwners ?? []).map((memberId) => ({ memberId }));
      }
      if (sql.includes('FOR UPDATE')) {
        const ids = (query.values ?? []).filter((value): value is string => typeof value === 'string');
        return [
          { id: ids[0] ?? 'primary', organizationId: 'org-1', deletedAt: null },
          { id: ids[1] ?? 'secondary', organizationId: 'org-1', deletedAt: null },
        ];
      }
      return [];
    },
    user: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) => {
        logCall('user.findUnique', where);
        if (where.id === 'primary') return makeMockUser({ id: 'primary', email: 'primary@example.com', fullName: 'Primary', enrolledProgram: 'tech' });
        if (where.id === 'secondary') return makeMockUser({ id: 'secondary', email: 'secondary@example.com', fullName: 'Secondary', enrolledProgram: 'tech' });
        if (where.id === 'conflict-secondary') return makeMockUser({ id: 'conflict-secondary', email: 'conflict@example.com', fullName: 'Conflict', enrolledProgram: 'health' });
        if (where.id === 'deleted') return makeMockUser({ id: 'deleted', email: 'deleted@example.com', deletedAt: new Date() });
        return null;
      },
      update: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        logCall('user.update', { where, data });
        return { id: where.id, ...data };
      },
    },
    counselor: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) => {
        logCall('counselor.findUnique', where);
        return null;
      },
    },
    mentor: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) => {
        logCall('mentor.findUnique', where);
        return null;
      },
    },
    partnerUser: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) => {
        logCall('partnerUser.findUnique', where);
        return null;
      },
    },
    employer: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) => {
        logCall('employer.findUnique', where);
        return null;
      },
    },
    profile: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) => {
        logCall('profile.findUnique', where);
        const userId = where.userId as string | undefined;
        return userId && profiles[userId] ? { userId, ...profiles[userId] } : null;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: { userId: string } }) => {
        const key = String(where.userId);
        const row = profiles[key];
        if (!row || row.role !== where.role || row.id !== where.id) return { count: 0 };
        profiles[data.userId] = row;
        delete profiles[key];
        return { count: 1 };
      },
      update: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        logCall('profile.update', args);
        const userId = (args.where.userId ?? args.data.userId) as string | undefined;
        if (userId && profiles[userId]) Object.assign(profiles[userId], args.data);
        else if (userId) profiles[userId] = { ...args.data };
        return { userId, ...(userId ? profiles[userId] : args.data) };
      },
    },
    memberPoints: {
      findUnique: async ({ where }: { where: Record<string, unknown> }) => {
        logCall('memberPoints.findUnique', where);
        return memberPointsRow;
      },
      update: async (args: unknown) => {
        logCall('memberPoints.update', args);
        return {};
      },
      upsert: async (args: unknown) => {
        logCall('memberPoints.upsert', args);
        return {};
      },
    },
    courseProgress: {
      findMany: async () => {
        logCall('courseProgress.findMany', {});
        return [];
      },
    },
    memberProgramProgress: {
      findMany: async () => {
        logCall('memberProgramProgress.findMany', {});
        return [];
      },
    },
    workflowDiagnostic: {
      ...generated.workflowDiagnostic,
      create: async (args: unknown) => {
        logCall('workflowDiagnostic.create', args);
        return {};
      },
    },
  } as unknown as Prisma.TransactionClient;
}

type MockTxExtras = {
  calls: string[];
  user: {
    findUnique: (args: { where: Record<string, unknown> }) => Promise<ReturnType<typeof makeMockUser> | null>;
  };
  wioaReviewSnapshot: {
    findFirst: (args: { where: { userId?: string } }) => Promise<{ decision: string; createdAt: Date } | null>;
  };
};

afterEach(() => vi.unstubAllEnvs());

describe('enrollment agreement merge safeguards', () => {
  const installed = { submissions: true, locks: true };

  it.each(['primary', 'secondary'])('blocks agreement history or a fence on %s before any mutation', async (memberId) => {
    vi.stubEnv('ENROLLMENT_AGREEMENTS_ENABLED', 'false');
    const tx = makeMockTx({ agreementSchema: installed, agreementOwners: [memberId] });

    const conflicts = await checkMergeConflicts(tx, 'primary', 'secondary');
    expect(conflicts[0]).toMatchObject({
      field: 'enrollmentAgreement',
      primaryValue: memberId === 'primary',
      secondaryValue: memberId === 'secondary',
    });
    expect(conflicts[0].message).toContain('map the agreement records before merging');
    await expect(executeMemberMerge(tx, 'primary', 'secondary', 'admin-1')).rejects.toThrow('Signed documents will not be transferred automatically');
    expect((tx as unknown as MockTxExtras).calls.some((call) => call.startsWith('user.update'))).toBe(false);
  });

  it('checks all revisions and all fence states only after both user locks during execution', async () => {
    vi.stubEnv('VERCEL_ENV', 'production');
    vi.stubEnv('PRISMA_FLATTEN_TX', '0');
    const tx = makeMockTx({ agreementSchema: installed });
    await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    const calls = (tx as unknown as MockTxExtras).calls;
    const linkLock = calls.findIndex((call) => call.includes('FROM tokenized_link') && call.includes('FOR UPDATE'));
    const lockIndex = calls.findIndex((call) => call.includes('FROM users AS merge_user') && call.includes('FOR UPDATE'));
    const profileLock = calls.findIndex((call) => call.includes('FROM profiles') && call.includes('FOR UPDATE'));
    const ownershipIndex = calls.findIndex((call) => call.includes('FROM enrollment_agreement_submissions'));
    const mutationIndex = calls.findIndex((call) => call.startsWith('user.update'));
    expect(linkLock).toBeGreaterThanOrEqual(0);
    expect(calls[linkLock]).toContain('ORDER BY id FOR UPDATE');
    expect(lockIndex).toBeGreaterThan(linkLock);
    expect(profileLock).toBeGreaterThan(lockIndex);
    expect(ownershipIndex).toBeGreaterThan(lockIndex);
    expect(mutationIndex).toBeGreaterThan(ownershipIndex);
    expect(calls[lockIndex]).toContain('ORDER BY merge_user.id');
    expect(calls[ownershipIndex]).toContain('FROM enrollment_agreement_operation_locks');
    expect(calls[ownershipIndex]).not.toMatch(/is_current|status|state/);
  });

  it.each(['preview', 'development'])('refuses even an empty installed schema in flattened %s transactions', async (environment) => {
    vi.stubEnv('VERCEL_ENV', environment);
    const tx = makeMockTx({ agreementSchema: installed });
    const conflicts = await checkMergeConflicts(tx, 'primary', 'secondary');
    expect(conflicts[0].field).toBe('enrollmentAgreementTransaction');
    await expect(executeMemberMerge(tx, 'primary', 'secondary', 'admin-1')).rejects.toThrow('requires an interactive READ COMMITTED transaction');
    expect((tx as unknown as MockTxExtras).calls.some((call) => call.startsWith('user.update'))).toBe(false);
  });

  it('refuses explicit transaction flattening and repeatable-read snapshots', async () => {
    vi.stubEnv('VERCEL_ENV', '');
    vi.stubEnv('PRISMA_FLATTEN_TX', '1');
    await expect(executeMemberMerge(makeMockTx({ agreementSchema: installed }), 'primary', 'secondary', 'admin-1'))
      .rejects.toThrow('requires an interactive READ COMMITTED transaction');
    vi.stubEnv('PRISMA_FLATTEN_TX', '0');
    await expect(executeMemberMerge(makeMockTx({ agreementSchema: { ...installed, isolation: 'repeatable read' } }), 'primary', 'secondary', 'admin-1'))
      .rejects.toThrow('requires an interactive READ COMMITTED transaction');
  });

  it('preserves pre-migration merge availability even in preview', async () => {
    vi.stubEnv('VERCEL_ENV', 'preview');
    const tx = makeMockTx();
    await expect(executeMemberMerge(tx, 'primary', 'secondary', 'admin-1')).resolves.toMatchObject({ secondaryId: 'secondary' });
    expect((tx as unknown as MockTxExtras).calls.some((call) => call.includes('FROM enrollment_agreement_submissions'))).toBe(false);
  });

  it.each([
    { submissions: true, locks: false },
    { submissions: false, locks: true },
  ])('fails closed with a partially installed schema: %j', async (agreementSchema) => {
    const tx = makeMockTx({ agreementSchema });
    await expect(executeMemberMerge(tx, 'primary', 'secondary', 'admin-1')).rejects.toThrow('safeguards are not fully installed');
    expect((tx as unknown as MockTxExtras).calls.some((call) => call.startsWith('user.update'))).toBe(false);
  });

  it('does not treat a malformed capability response or a database outage as missing migration', async () => {
    const tx = makeMockTx();
    tx.$queryRaw = vi.fn().mockResolvedValue([]);
    await expect(checkMergeConflicts(tx, 'primary', 'secondary')).rejects.toThrow('safeguards could not be checked');
    tx.$queryRaw = vi.fn().mockRejectedValue(new Error('database unavailable'));
    await expect(checkMergeConflicts(tx, 'primary', 'secondary')).rejects.toThrow('database unavailable');
  });
});

describe('member-owned records that cannot follow a merge', () => {
  it.each([
    { model: 'memberLabDraft', owner: 'userId', reason: /lab work/i },
    { model: 'trainingBillingPacket', owner: 'memberId', reason: /billing packet/i },
  ])('rechecks $model after a clean preview and refuses to hide it', async ({ model, owner, reason }) => {
    const enrollment = { id: 'enrollment', userId: 'secondary', programSlug: 'tech' };
    const rows: MockRows = { courseEnrollment: [enrollment] };
    const tx = makeMockTx({ rows });
    const preview = () => buildMergePreview(tx, 'primary', 'secondary');
    expect((await preview()).conflicts).toEqual([]);

    // A record can arrive after preview but before a staff member confirms.
    rows[model] = [{ id: 'record', organizationId: 'org-1', [owner]: 'secondary' }];
    await expect(executeMemberMerge(tx, 'primary', 'secondary', 'admin-1')).rejects.toThrow(reason);
    expect(enrollment.userId).toBe('secondary');
    expect((tx as unknown as MockTxExtras).calls.some((call) => call.startsWith('user.update'))).toBe(false);
    const { conflicts } = await preview();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].message).toMatch(reason);
    expect(conflicts[0].message).toMatch(/support/i);
  });

  it('allows work owned by the survivor and leaves the original billing signer in place', async () => {
    const packet = { id: 'packet', organizationId: 'org-1', memberId: 'primary', signedById: 'secondary' };
    const tx = makeMockTx({ rows: {
      memberLabDraft: [{ id: 'draft', organizationId: 'org-1', userId: 'primary' }],
      trainingBillingPacket: [packet],
    } });
    expect((await buildMergePreview(tx, 'primary', 'secondary')).conflicts).toEqual([]);
    await expect(executeMemberMerge(tx, 'primary', 'secondary', 'admin-1')).resolves.toMatchObject({ secondaryId: 'secondary' });
    expect(packet.signedById).toBe('secondary');
  });
});

describe('checkMergeConflicts', () => {
  it('returns empty when both users have same enrolledProgram', async () => {
    const tx = makeMockTx();
    const conflicts = await checkMergeConflicts(tx, 'primary', 'secondary');
    expect(conflicts.length).toBe(0);
  });

  it('detects different enrolledProgram', async () => {
    const tx = makeMockTx();
    const conflicts = await checkMergeConflicts(tx, 'primary', 'conflict-secondary');
    expect(conflicts.length).toBe(1);
    expect(conflicts[0].field).toBe('enrolledProgram');
    expect(conflicts[0].message).toContain('tech vs health');
  });

  it('refuses to attach a counselor profile the primary does not already have', async () => {
    const tx = makeMockTx();
    (tx as unknown as { counselor: { findUnique: (args: { where: { userId: string } }) => Promise<{ id: string } | null> } }).counselor.findUnique =
      async ({ where }) => (where.userId === 'secondary' ? { id: 'counselor-1' } : null);

    const conflicts = await checkMergeConflicts(tx, 'primary', 'secondary');
    expect(conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        field: 'counselorProfile',
        primaryValue: false,
        secondaryValue: true,
      }),
    ]));
    await expect(executeMemberMerge(tx, 'primary', 'secondary', 'admin-1')).rejects.toThrow(
      'counselor profile this member does not',
    );
    expect((tx as unknown as MockTxExtras).calls.some((call) => call.startsWith('user.update'))).toBe(false);
  });

  it('refuses to move a privileged role the primary does not already hold', async () => {
    const tx = makeMockTx({
      rows: {
        userRole: [
          { userId: 'primary', roleId: 'role-member', role: { name: 'member' } },
          { userId: 'secondary', roleId: 'role-member', role: { name: 'member' } },
          { userId: 'secondary', roleId: 'role-admin', role: { name: 'admin' } },
        ],
      },
    });

    const conflicts = await checkMergeConflicts(tx, 'primary', 'secondary');
    expect(conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'userRole', secondaryValue: ['admin'] }),
    ]));
    await expect(executeMemberMerge(tx, 'primary', 'secondary', 'admin-1')).rejects.toThrow(
      'holds a role this member does not',
    );
    expect((tx as unknown as MockTxExtras).calls.some((call) => call.startsWith('user.update'))).toBe(false);
  });

  it('still allows merging a member into an account that already has the counselor profile', async () => {
    const tx = makeMockTx({
      rows: {
        userRole: [
          { userId: 'primary', roleId: 'role-counselor', role: { name: 'counselor' } },
          { userId: 'secondary', roleId: 'role-member', role: { name: 'member' } },
        ],
      },
    });
    (tx as unknown as { counselor: { findUnique: (args: { where: { userId: string } }) => Promise<{ id: string } | null> } }).counselor.findUnique =
      async ({ where }) => (where.userId === 'primary' ? { id: 'counselor-1' } : null);

    const conflicts = await checkMergeConflicts(tx, 'primary', 'secondary');
    expect(conflicts.filter((conflict) => conflict.field === 'counselorProfile' || conflict.field === 'userRole')).toEqual([]);
  });
});

describe('executeMemberMerge', () => {
  it('throws when primary not found', async () => {
    const tx = makeMockTx();
    await expect(executeMemberMerge(tx, 'missing', 'secondary', 'admin-1')).rejects.toThrow('One or both members not found');
  });

  it('throws when secondary is deleted', async () => {
    const tx = makeMockTx();
    await expect(executeMemberMerge(tx, 'primary', 'deleted', 'admin-1')).rejects.toThrow('Cannot merge deleted members');
  });

  it('throws when conflicts exist', async () => {
    const tx = makeMockTx();
    await expect(executeMemberMerge(tx, 'primary', 'conflict-secondary', 'admin-1')).rejects.toThrow('Merge blocked by 1 conflict');
  });

  it('fails closed before merge mutations when the secondary owns Coursera data', async () => {
    const tx = makeMockTx();
    const originalQuery = tx.$queryRaw;
    (tx as unknown as { $queryRaw: (query: Prisma.Sql) => Promise<unknown> }).$queryRaw = async (query) =>
      query.sql.includes('FOR UPDATE') ? originalQuery(query) : [{ source: 'course' }];

    await expect(
      executeMemberMerge(tx, 'primary', 'secondary', 'admin-1'),
    ).rejects.toThrow('secondary member has Coursera progress or identity mappings');

    const calls = (tx as unknown as MockTxExtras & { calls: string[] }).calls;
    expect(calls.some((call) => call.startsWith('user.update'))).toBe(false);
  });

  it('soft-deletes secondary and logs merge', async () => {
    const tx = makeMockTx();
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    expect(result.primaryId).toBe('primary');
    expect(result.secondaryId).toBe('secondary');
    expect(result.repointed).toEqual([]);

    // Should have updated secondary user with deletedAt + email suffix
    const calls = (tx as unknown as MockTxExtras).calls;
    const userUpdateCall = calls.find((c) => c.startsWith('user.update({"where":{"id":"secondary"}'));
    expect(userUpdateCall).toBeDefined();
    expect(userUpdateCall).toContain('deletedAt');
    expect(userUpdateCall).toContain('.merged-secondary');

    // Should have logged merge
    const logCall = calls.find((c) => c.startsWith('workflowDiagnostic.create'));
    expect(logCall).toBeDefined();
    expect(logCall).toContain('member_merge');
  });

  it('merges scalar fields when secondary has values primary lacks', async () => {
    const tx = makeMockTx();
    // Override primary to have null phone, secondary to have phone
    (tx as unknown as MockTxExtras).user.findUnique = async ({ where }: { where: Record<string, unknown> }) => {
      if (where.id === 'primary') return makeMockUser({ id: 'primary', phone: null, email: 'primary@example.com' });
      if (where.id === 'secondary') return makeMockUser({ id: 'secondary', phone: '555-1234', email: 'secondary@example.com' });
      return null;
    };

    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    expect(result.mergedFields).toContain('phone');
  });
});


describe('assessment attempt merge accounting', () => {
  const firstDate = new Date('2026-10-01T12:00:00Z');
  const secondDate = new Date('2026-10-02T12:00:00Z');
  const requestedAt = new Date('2026-10-03T12:00:00Z');
  const first = {
    assessmentCompleted: true,
    assessmentCompletedAt: firstDate,
    assessmentScore: 60,
    assessmentScorePct: 60,
    assessmentAnswers: { 1: 'A', 2: 'B' },
    assessmentAttemptCount: 1,
  };
  const firstArchive = {
    score: 60, scorePct: 60, answers: { 1: 'A', 2: 'B' },
    programInterest: null, completedAt: firstDate.toISOString(),
    requestedAt: requestedAt.toISOString(), allowedBy: 'admin-1',
  };

  async function mergeAssessments(primary: Record<string, unknown>, secondary: Record<string, unknown>) {
    const tx = makeMockTx();
    (tx as unknown as MockTxExtras).user.findUnique = async ({ where }) =>
      makeMockUser({ id: String(where.id), ...(where.id === 'primary' ? primary : secondary) });
    const preview = await buildMergePreview(tx, 'primary', 'secondary');
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    const call = (tx as unknown as MockTxExtras).calls.find((entry) =>
      entry.startsWith('user.update({"where":{"id":"primary"}'),
    );
    const data = call ? JSON.parse(call.slice('user.update('.length, -1)).data : {};
    return { data, result, preview };
  }

  it('counts both distinct completed results, archives the secondary, and revokes pending permission', async () => {
    const { data, preview, result } = await mergeAssessments({
      ...first, assessmentAnswers: null, assessmentRetakeRequestedAt: requestedAt,
    }, {
      ...first, assessmentCompletedAt: secondDate, assessmentScore: 80, assessmentScorePct: 80,
    });
    expect(data.assessmentAttemptCount).toBe(2);
    expect(data.assessmentRetakeRequestedAt).toBeNull();
    expect(data.assessmentHistory).toEqual([expect.objectContaining({
      completedAt: secondDate.toISOString(), score: 80, scorePct: 80,
      answers: { 1: 'A', 2: 'B' }, sourceMemberId: 'secondary',
    })]);
    // The primary's missing answers belong to its own result; the merge must
    // not pair the secondary answer sheet with the primary score.
    expect(data).not.toHaveProperty('assessmentAnswers');
    expect(data).not.toHaveProperty('assessmentScore');
    expect(preview.scalarFieldsToMerge).toEqual(expect.arrayContaining([
      'assessmentAttemptCount', 'assessmentHistory', 'assessmentRetakeRequestedAt',
    ]));
    expect(result.mergedFields).toEqual(expect.arrayContaining(preview.scalarFieldsToMerge));
  });

  it('copies the complete secondary result and its two-attempt cap onto an empty primary', async () => {
    const { data } = await mergeAssessments({}, {
      ...first, assessmentCompletedAt: secondDate, assessmentScore: null,
      assessmentAttemptCount: 2, assessmentHistory: [firstArchive],
      assessmentRetakeRequestedAt: requestedAt,
    });
    expect(data).toMatchObject({
      assessmentAttemptCount: 2, assessmentCompleted: true,
      assessmentCompletedAt: secondDate.toISOString(), assessmentScorePct: 60,
      assessmentAnswers: { 1: 'A', 2: 'B' }, assessmentHistory: [firstArchive],
    });
    expect(data).not.toHaveProperty('assessmentRetakeRequestedAt');
    expect(data).not.toHaveProperty('assessmentScore');
  });

  it('preserves both histories and all counted attempts, including historical totals over two', async () => {
    const secondaryArchive = { ...firstArchive, completedAt: '2026-09-01T12:00:00.000Z', legacyDiagnosticId: 'legacy-2' };
    const { data } = await mergeAssessments({
      ...first, assessmentAttemptCount: 3, assessmentHistory: [firstArchive],
    }, {
      ...first, assessmentCompletedAt: secondDate, assessmentAttemptCount: 2,
      assessmentHistory: [secondaryArchive], assessmentRetakeRequestedAt: requestedAt,
    });
    expect(data.assessmentAttemptCount).toBe(5);
    expect(data.assessmentHistory).toEqual([
      firstArchive, secondaryArchive,
      expect.objectContaining({ completedAt: secondDate.toISOString(), sourceMemberId: 'secondary' }),
    ]);
  });

  it('dedupes a proven shared dated result despite answer-object key order or authorization metadata', async () => {
    const { data } = await mergeAssessments({
      ...first, assessmentHistory: [firstArchive], assessmentRetakeRequestedAt: requestedAt,
    }, {
      ...first, assessmentAnswers: { 2: 'B', 1: 'A' },
      assessmentHistory: [{ ...firstArchive, allowedBy: 'counselor-2' }],
    });
    expect(data).not.toHaveProperty('assessmentAttemptCount');
    expect(data).not.toHaveProperty('assessmentRetakeRequestedAt');
    expect(data).not.toHaveProperty('assessmentHistory');
  });

  it('does not treat equal scores on separate dates as one attempt', async () => {
    const { data } = await mergeAssessments(first, { ...first, assessmentCompletedAt: secondDate });
    expect(data.assessmentAttemptCount).toBe(2);
    expect(data.assessmentHistory).toHaveLength(1);
  });

  it('does not treat undated equal results on separate accounts as one attempt', async () => {
    const { data } = await mergeAssessments({ ...first, assessmentCompletedAt: null }, {
      ...first, assessmentCompletedAt: null,
    });
    expect(data.assessmentAttemptCount).toBe(2);
    expect(data.assessmentHistory).toEqual([expect.objectContaining({ completedAt: null })]);
  });

  it('does not count an undated current result again when its authorization already archived it', async () => {
    const undatedArchive = { ...firstArchive, completedAt: null };
    const { data } = await mergeAssessments({}, {
      ...first, assessmentCompletedAt: null, assessmentRetakeRequestedAt: requestedAt,
      assessmentHistory: [undatedArchive],
    });
    expect(data.assessmentAttemptCount).toBe(1);
    expect(data.assessmentRetakeRequestedAt).toBe(requestedAt.toISOString());
    expect(data.assessmentHistory).toEqual([undatedArchive]);
  });

  it('retains an undated final authorization after PostgreSQL rounds a fractional request timestamp', async () => {
    const roundedPending = new Date('2026-10-15T10:00:00.074Z');
    const postgresArchive = { ...firstArchive, completedAt: null, requestedAt: '2026-10-15T10:00:00.074+00:00' };
    const { data } = await mergeAssessments({}, {
      ...first, assessmentCompletedAt: null, assessmentRetakeRequestedAt: roundedPending,
      assessmentHistory: [postgresArchive],
    });
    expect(data.assessmentAttemptCount).toBe(1);
    expect(data.assessmentRetakeRequestedAt).toBe(roundedPending.toISOString());
    expect(data.assessmentHistory).toEqual([postgresArchive]);
  });

  it('raises stale counters to cover distinct history and the current completed result', async () => {
    const { data } = await mergeAssessments({
      ...first, assessmentAttemptCount: 0, assessmentCompletedAt: secondDate,
      assessmentHistory: [firstArchive], assessmentRetakeRequestedAt: requestedAt,
    }, {});
    expect(data.assessmentAttemptCount).toBe(2);
    expect(data.assessmentRetakeRequestedAt).toBeNull();
  });

  it('uses the assessment state after acquiring row locks when a submission won the race', async () => {
    const tx = makeMockTx();
    let locked = false;
    const originalQuery = tx.$queryRaw;
    (tx as unknown as { $queryRaw: (query: Prisma.Sql) => Promise<unknown> }).$queryRaw = async (query) => {
      const rows = await originalQuery(query);
      if (query.sql.includes('FROM users AS merge_user') && query.sql.includes('FOR UPDATE')) locked = true;
      return rows;
    };
    (tx as unknown as MockTxExtras).user.findUnique = async ({ where }) => makeMockUser({
      id: String(where.id),
      ...(where.id === 'primary'
        ? locked ? first : {}
        : { ...first, assessmentCompletedAt: secondDate }),
    });
    await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    const call = (tx as unknown as MockTxExtras).calls.find((entry) =>
      entry.startsWith('user.update({"where":{"id":"primary"}'),
    );
    const { data } = JSON.parse(call!.slice('user.update('.length, -1));
    expect(data.assessmentAttemptCount).toBe(2);
    expect(data.assessmentHistory).toEqual([expect.objectContaining({ completedAt: secondDate.toISOString() })]);
    expect(data).not.toHaveProperty('assessmentCompletedAt');
  });
});

describe('collision planning (the duplicate key never reaches PostgreSQL)', () => {
  function pointsRows() {
    return {
      pointsTransaction: [
        // both members completed the assessment: same (event, entityId)
        { userId: 'primary', event: 'assessment_completed', entityId: '', points: 100 },
        { userId: 'secondary', event: 'assessment_completed', entityId: '', points: 100 },
        { userId: 'secondary', event: 'course_completed', entityId: 'intro', points: 75 },
        { userId: 'secondary', event: 'job_application', entityId: 'app-1', points: 25 },
      ],
    };
  }

  it('moves the rows that do not collide and leaves the one that does', async () => {
    const rows = pointsRows();
    const tx = makeMockTx({ rows });
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');

    const moved = rows.pointsTransaction.filter((row) => row.userId === 'primary');
    const stranded = rows.pointsTransaction.filter((row) => row.userId === 'secondary');
    expect(moved).toHaveLength(3);
    expect(stranded).toHaveLength(1);
    expect(stranded[0].event).toBe('assessment_completed');
    // Exactly one assessment award on the merged member — not two, not zero.
    expect(moved.filter((row) => row.event === 'assessment_completed')).toHaveLength(1);

    const report = result.repointed.find((entry) => entry.startsWith('pointsTransaction.userId'));
    expect(report).toBe('pointsTransaction.userId(2, 1 kept on the merged account)');
  });

  it('recomputes the points counter from the ledger that resulted', async () => {
    const rows = pointsRows();
    const tx = makeMockTx({ rows, memberPointsRow: { totalPoints: 100 } });
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');

    const upsert = (tx as unknown as MockTxExtras).calls.find((call) => call.startsWith('memberPoints.upsert'));
    expect(upsert).toBeDefined();
    // 100 kept + 75 + 25 moved. The stranded duplicate is not counted.
    expect(upsert).toContain('"totalPoints":200');
    expect(result.mergedFields.some((field) => field.startsWith('memberPoints.totalPoints'))).toBe(true);
  });

  it('leaves the counter alone when the ledger already agrees with it', async () => {
    const rows = { pointsTransaction: [{ userId: 'primary', event: 'daily_study', entityId: 'd1', points: 5 }] };
    const tx = makeMockTx({ rows, memberPointsRow: { totalPoints: 5 } });
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    const upsert = (tx as unknown as MockTxExtras).calls.find((call) => call.startsWith('memberPoints.upsert'));
    expect(upsert).toBeUndefined();
    expect(result.mergedFields.some((field) => field.startsWith('memberPoints.totalPoints'))).toBe(false);
  });

  it('moves everything when nothing collides', async () => {
    const rows = {
      pointsTransaction: [
        { userId: 'primary', event: 'resume_uploaded', entityId: 'first-upload', points: 50 },
        { userId: 'secondary', event: 'course_completed', entityId: 'intro', points: 75 },
      ],
    };
    const tx = makeMockTx({ rows, memberPointsRow: { totalPoints: 50 } });
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    expect(rows.pointsTransaction.every((row) => row.userId === 'primary')).toBe(true);
    expect(result.repointed).toContain('pointsTransaction.userId(1)');
    const upsert = (tx as unknown as MockTxExtras).calls.find((call) => call.startsWith('memberPoints.upsert'));
    expect(upsert).toContain('"totalPoints":125');
  });

  it('keeps a singly-unique row on the merged account rather than failing', async () => {
    // preScreeningDraft.userId is unique on its own and resolves keepPrimary:
    // an unsubmitted draft the primary already has its own version of.
    const rows = {
      preScreeningDraft: [
        { userId: 'primary', id: 'psd-primary' },
        { userId: 'secondary', id: 'psd-secondary' },
      ],
    };
    const tx = makeMockTx({ rows });
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    expect(rows.preScreeningDraft.find((row) => row.id === 'psd-secondary')?.userId).toBe('secondary');
    expect(result.repointed).toContain('preScreeningDraft.userId(0, 1 kept on the merged account)');
  });

  it('refuses the merge outright when two real records compete', async () => {
    // Both members have a placement. No rule can honestly pick, so the merge
    // is blocked as a named conflict instead of one being stranded silently.
    const rows = {
      placedOutcome: [
        { userId: 'primary', id: 'po-primary' },
        { userId: 'secondary', id: 'po-secondary' },
      ],
    };
    const tx = makeMockTx({ rows });
    await expect(executeMemberMerge(tx, 'primary', 'secondary', 'admin-1')).rejects.toThrow(
      /Merge blocked by/,
    );
    // Nothing moved.
    expect(rows.placedOutcome.find((row) => row.id === 'po-secondary')?.userId).toBe('secondary');
  });

  it('lifts the stronger value onto the primary instead of revoking it', async () => {
    const rows = {
      learningProgress: [
        { id: 'lp-primary', userId: 'primary', pathwayId: 'p1', completed: false, progress: 0 },
        { id: 'lp-secondary', userId: 'secondary', pathwayId: 'p1', completed: true, progress: 90 },
      ],
    };
    const tx = makeMockTx({ rows });
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');

    const primaryRow = rows.learningProgress.find((row) => row.id === 'lp-primary')!;
    expect(primaryRow.completed).toBe(true);
    expect(primaryRow.progress).toBe(90);
    // Nothing deleted: the duplicate stays on the archived account.
    expect(rows.learningProgress.find((row) => row.id === 'lp-secondary')?.userId).toBe('secondary');
    expect(result.repointed).toContain('learningProgress.userId(0, 1 kept on the merged account, 1 lifted onto the primary)');
  });

  it('does not drag the primary backwards when its row is already stronger', async () => {
    const rows = {
      learningProgress: [
        { id: 'lp-primary', userId: 'primary', pathwayId: 'p1', completed: true, progress: 100 },
        { id: 'lp-secondary', userId: 'secondary', pathwayId: 'p1', completed: false, progress: 5 },
      ],
    };
    const tx = makeMockTx({ rows });
    await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    const primaryRow = rows.learningProgress.find((row) => row.id === 'lp-primary')!;
    expect(primaryRow.progress).toBe(100);
    expect(primaryRow.completed).toBe(true);
  });

  it('moves WIOA review history onto the surviving account so a staff not_eligible is not forgotten', async () => {
    const rows = {
      wioaReviewSnapshot: [
        {
          id: 'snap-not-eligible',
          userId: 'secondary',
          source: 'wioa_review',
          decision: 'not_eligible',
        },
        {
          id: 'snap-pending',
          userId: 'secondary',
          source: 'wioa_review',
          decision: 'pending',
        },
        {
          id: 'snap-primary-verified',
          userId: 'primary',
          source: 'wioa_review',
          decision: 'verified',
        },
      ],
    };
    const tx = makeMockTx({ rows });
    const preview = await buildMergePreview(tx, 'primary', 'secondary');
    expect(preview.relationsToRepoint).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          model: 'wioaReviewSnapshot',
          field: 'userId',
          count: 2,
          moving: 2,
          keptOnSecondary: 0,
        }),
      ]),
    );

    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    const owner = (id: string) => rows.wioaReviewSnapshot.find((row) => row.id === id)?.userId;
    expect(owner('snap-not-eligible')).toBe('primary');
    expect(owner('snap-pending')).toBe('primary');
    expect(owner('snap-primary-verified')).toBe('primary');
    expect(rows.wioaReviewSnapshot.find((row) => row.id === 'snap-not-eligible')?.decision).toBe(
      'not_eligible',
    );
    expect(result.repointed).toContain('wioaReviewSnapshot.userId(2)');
  });

  it('moves pending guardian-consent and questionnaire tokens onto the surviving account', async () => {
    const rows = {
      tokenizedLink: [
        {
          id: 'consent-open',
          subjectUserId: 'secondary',
          type: 'guardian_consent',
          createdById: 'staff-1',
          consumedAt: null,
        },
        {
          id: 'consent-done',
          subjectUserId: 'secondary',
          type: 'guardian_consent',
          createdById: 'staff-1',
          consumedAt: new Date('2026-12-01T00:00:00Z'),
        },
        {
          id: 'questionnaire',
          subjectUserId: 'secondary',
          type: 'eligibility_questionnaire',
          createdById: 'staff-1',
          consumedAt: null,
        },
        {
          id: 'primary-own',
          subjectUserId: 'primary',
          type: 'guardian_consent',
          createdById: 'staff-1',
          consumedAt: null,
        },
      ],
    };
    const tx = makeMockTx({ rows });
    const preview = await buildMergePreview(tx, 'primary', 'secondary');
    expect(preview.relationsToRepoint).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          model: 'tokenizedLink',
          field: 'subjectUserId',
          count: 3,
          moving: 3,
          keptOnSecondary: 0,
        }),
      ]),
    );

    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    const owner = (id: string) => rows.tokenizedLink.find((row) => row.id === id)?.subjectUserId;
    expect(owner('consent-open')).toBe('primary');
    expect(owner('consent-done')).toBe('primary');
    expect(owner('questionnaire')).toBe('primary');
    expect(owner('primary-own')).toBe('primary');
    expect(rows.tokenizedLink.find((row) => row.id === 'consent-open')?.createdById).toBe('staff-1');
    expect(result.repointed).toContain('tokenizedLink.subjectUserId(3)');
  });

  it('lifts guardian consent onto the surviving profile when both accounts already have one', async () => {
    const consentedAt = new Date('2026-12-15T12:00:00Z');
    const profiles = {
      primary: { isMinor: true, parentalConsentGiven: false, parentGuardianName: null },
      secondary: {
        isMinor: true,
        parentalConsentGiven: true,
        parentalConsentDate: consentedAt,
        parentGuardianName: 'Pat Guardian',
        parentGuardianEmail: 'pat@example.test',
        parentGuardianPhone: '555-0100',
      },
    };
    const tx = makeMockTx({ profiles });
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    expect(profiles.primary).toMatchObject({
      isMinor: true,
      parentalConsentGiven: true,
      parentalConsentDate: consentedAt,
      parentGuardianName: 'Pat Guardian',
      parentGuardianEmail: 'pat@example.test',
      parentGuardianPhone: '555-0100',
    });
    expect(profiles.secondary.parentalConsentGiven).toBe(true);
    expect(result.repointed).toContain('profile.guardianConsent(lifted)');
  });

  it('does not overwrite guardian consent the surviving profile already holds', async () => {
    const profiles = {
      primary: {
        isMinor: true,
        parentalConsentGiven: true,
        parentGuardianName: 'Keep This',
      },
      secondary: {
        isMinor: true,
        parentalConsentGiven: true,
        parentGuardianName: 'Other Guardian',
      },
    };
    const tx = makeMockTx({ profiles });
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    expect(profiles.primary.parentGuardianName).toBe('Keep This');
    expect(result.repointed).not.toContain('profile.guardianConsent(lifted)');
  });

  it('moves study history to the survivor and keeps the survivor\'s reading on the same course and day', async () => {
    const day = () => new Date('2026-12-23T00:00:00.000Z');
    const rows = {
      courseraLearningHoursSnapshot: [
        { id: 's-primary', userId: 'primary', courseraCourseId: 'c1', snapshotDate: day(), learningHours: 3 },
        // Same course and day: the primary's row stays, the duplicate stays on the archived account.
        { id: 's-dup', userId: 'secondary', courseraCourseId: 'c1', snapshotDate: day(), learningHours: 5 },
        // Different day and a different course: both follow the member.
        { id: 's-next-day', userId: 'secondary', courseraCourseId: 'c1', snapshotDate: new Date('2026-12-24T00:00:00.000Z'), learningHours: 6 },
        { id: 's-other-course', userId: 'secondary', courseraCourseId: 'c2', snapshotDate: day(), learningHours: 1 },
      ],
    };
    const tx = makeMockTx({ rows });
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');

    const owner = (id: string) => rows.courseraLearningHoursSnapshot.find((row) => row.id === id)?.userId;
    expect(owner('s-primary')).toBe('primary');
    expect(owner('s-dup')).toBe('secondary');
    expect(owner('s-next-day')).toBe('primary');
    expect(owner('s-other-course')).toBe('primary');
    // The primary's own reading is untouched.
    expect(rows.courseraLearningHoursSnapshot.find((row) => row.id === 's-primary')?.learningHours).toBe(3);
    expect(result.repointed).toContain(
      'courseraLearningHoursSnapshot.userId(2, 1 kept on the merged account)',
    );
  });

  it('reports which relation failed instead of calling everything a constraint conflict', async () => {
    const tx = makeMockTx();
    (tx as unknown as Record<string, unknown>).userCertification = {
      count: async () => 1,
      findMany: async () => {
        throw new Error('boom');
      },
      updateMany: async () => ({ count: 0 }),
    };
    await expect(executeMemberMerge(tx, 'primary', 'secondary', 'admin-1')).rejects.toThrow(
      /repointing userCertification\.userId/,
    );
    // The old code swallowed this and kept going on an aborted transaction.
    await expect(executeMemberMerge(tx, 'primary', 'secondary', 'admin-1')).rejects.not.toThrow(
      /constraint conflict/,
    );
  });
});

describe('coursera enrollment approval merge', () => {
  const approvedAt = new Date('2026-09-05T12:00:00Z');
  const minorWithoutConsent = { isMinor: true, parentalConsentGiven: false };
  const minorWithConsent = { isMinor: true, parentalConsentGiven: true };

  async function mergeApproval(args: {
    primary: Record<string, unknown>;
    secondary: Record<string, unknown>;
    primaryProfile?: { isMinor: boolean; parentalConsentGiven: boolean } | null;
    secondaryProfile?: { isMinor: boolean; parentalConsentGiven: boolean } | null;
  }) {
    const tx = makeMockTx({ profiles: {
      ...(args.primaryProfile && { primary: { id: 'p', role: 'member', ...args.primaryProfile } }),
      ...(args.secondaryProfile && { secondary: { id: 's', role: 'member', ...args.secondaryProfile } }),
    } });
    const extras = tx as unknown as MockTxExtras;
    extras.user.findUnique = async ({ where }) =>
      makeMockUser({
        id: String(where.id),
        email: `${where.id}@example.com`,
        ...(where.id === 'primary' ? args.primary : args.secondary),
      });
    const preview = await buildMergePreview(tx, 'primary', 'secondary');
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    const call = extras.calls.find((entry) =>
      entry.startsWith('user.update({"where":{"id":"primary"}'),
    );
    const data = call ? JSON.parse(call.slice('user.update('.length, -1)).data as Record<string, unknown> : {};
    return { data, result, preview };
  }

  it('does not copy a duplicate approval onto a minor without guardian consent', async () => {
    const { data, preview, result } = await mergeApproval({
      primary: { courseraEnrollmentApproved: false },
      secondary: {
        courseraEnrollmentApproved: true,
        courseraEnrollmentApprovedAt: approvedAt,
        courseraEnrollmentApprovedById: 'admin-2',
      },
      primaryProfile: minorWithoutConsent,
    });
    expect(data).not.toHaveProperty('courseraEnrollmentApproved');
    expect(data).not.toHaveProperty('courseraEnrollmentApprovedAt');
    expect(data).not.toHaveProperty('courseraEnrollmentApprovedById');
    expect(preview.scalarFieldsToMerge).not.toContain('courseraEnrollmentApproved');
    expect(result.mergedFields).not.toContain('courseraEnrollmentApproved');
  });

  it('copies a duplicate approval onto a consented minor', async () => {
    const { data, preview, result } = await mergeApproval({
      primary: { courseraEnrollmentApproved: false },
      secondary: {
        courseraEnrollmentApproved: true,
        courseraEnrollmentApprovedAt: approvedAt,
        courseraEnrollmentApprovedById: 'admin-2',
      },
      primaryProfile: minorWithConsent,
    });
    expect(data.courseraEnrollmentApproved).toBe(true);
    expect(data.courseraEnrollmentApprovedAt).toBe(approvedAt.toISOString());
    expect(data.courseraEnrollmentApprovedById).toBe('admin-2');
    expect(preview.scalarFieldsToMerge).toEqual(expect.arrayContaining([
      'courseraEnrollmentApproved',
      'courseraEnrollmentApprovedAt',
      'courseraEnrollmentApprovedById',
    ]));
    expect(result.mergedFields).toEqual(expect.arrayContaining(preview.scalarFieldsToMerge));
  });

  it('leaves an already-approved survivor approved even without consent', async () => {
    const { data } = await mergeApproval({
      primary: {
        courseraEnrollmentApproved: true,
        courseraEnrollmentApprovedAt: approvedAt,
        courseraEnrollmentApprovedById: 'admin-1',
      },
      secondary: { courseraEnrollmentApproved: false },
      primaryProfile: minorWithoutConsent,
    });
    expect(data).not.toHaveProperty('courseraEnrollmentApproved');
  });

  it('does not copy a duplicate approval when only the duplicate has the minor profile', async () => {
    const { data, preview, result } = await mergeApproval({
      primary: { courseraEnrollmentApproved: false },
      secondary: {
        courseraEnrollmentApproved: true,
        courseraEnrollmentApprovedAt: approvedAt,
        courseraEnrollmentApprovedById: 'admin-2',
      },
      secondaryProfile: minorWithoutConsent,
    });
    expect(data).not.toHaveProperty('courseraEnrollmentApproved');
    expect(preview.scalarFieldsToMerge).not.toContain('courseraEnrollmentApproved');
    expect(result.mergedFields).not.toContain('courseraEnrollmentApproved');
  });

  it('previews the same approval as execution when consent lifts onto an existing profile', async () => {
    const { data, preview } = await mergeApproval({
      primary: { courseraEnrollmentApproved: false },
      secondary: { courseraEnrollmentApproved: true },
      primaryProfile: minorWithoutConsent,
      secondaryProfile: minorWithConsent,
    });
    expect(data.courseraEnrollmentApproved).toBe(true);
    expect(preview.scalarFieldsToMerge).toContain('courseraEnrollmentApproved');
  });

  it('copies a duplicate approval onto an adult', async () => {
    const { data, preview } = await mergeApproval({
      primary: { courseraEnrollmentApproved: false },
      secondary: {
        courseraEnrollmentApproved: true,
        courseraEnrollmentApprovedAt: approvedAt,
        courseraEnrollmentApprovedById: 'admin-2',
      },
      primaryProfile: { isMinor: false, parentalConsentGiven: false },
    });
    expect(data.courseraEnrollmentApproved).toBe(true);
    expect(preview.scalarFieldsToMerge).toContain('courseraEnrollmentApproved');
  });
});

describe('WIOA review reconciliation', () => {
  const earlier = new Date('2026-11-01');
  const later = new Date('2026-12-01');
  it.each([
    ['verified', later, 'not_eligible', later],
    ['verified', later, 'needs_info', later],
    ['needs_info', null, 'not_eligible', null],
    ['verified', later, 'not_eligible', null],
    ['not_eligible', earlier, 'verified', later],
    ['pending', later, 'not_eligible', earlier],
  ] as const)('uses one review: %s (%s) yields to %s (%s)', async (status, date, nextStatus, nextDate) => {
    const tx = makeMockTx();
    const extras = tx as unknown as MockTxExtras;
    extras.user.findUnique = async ({ where }) => makeMockUser({
      id: String(where.id),
      ...(where.id === 'primary' ? {
        wioaReviewStatus: status, wioaReviewedAt: date, wioaReviewNotes: 'Old notes', wioaReviewedByUserId: 'old',
      } : { wioaReviewStatus: nextStatus, wioaReviewedAt: nextDate }),
    });
    const preview = await buildMergePreview(tx, 'primary', 'secondary');
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    const write = extras.calls.find((call) => call.startsWith('user.update({"where":{"id":"primary"}'));
    expect(write).toBeDefined();
    const { data } = JSON.parse(write!.slice('user.update('.length, -1));
    expect(data).toMatchObject({ wioaReviewStatus: nextStatus, wioaReviewNotes: null, wioaReviewedByUserId: null });
    if (date !== nextDate) expect(data.wioaReviewedAt).toBe(nextDate?.toISOString() ?? null);
    expect(preview.scalarFieldsToMerge).toContain('wioaReviewStatus');
    expect(result.mergedFields).toEqual(preview.scalarFieldsToMerge);
  });

  it('keeps a pending resubmission on the survivor when the duplicate has a newer verified snapshot', async () => {
    const tx = makeMockTx();
    const extras = tx as unknown as MockTxExtras;
    const snapshots: Record<string, { decision: string; createdAt: Date }> = {
      primary: { decision: 'verified', createdAt: new Date('2026-01-01') },
      secondary: { decision: 'verified', createdAt: new Date('2026-01-10') },
    };
    extras.wioaReviewSnapshot.findFirst = async ({ where }) => snapshots[String(where.userId)] ?? null;
    extras.user.findUnique = async ({ where }) => makeMockUser({
      id: String(where.id),
      ...(where.id === 'primary'
        ? {
            wioaReviewStatus: 'pending',
            wioaReviewedAt: null,
            wioaReviewNotes: null,
            wioaReviewedByUserId: null,
            wioaQualificationJson: { version: 2, submittedAt: '2026-01-15' },
          }
        : {
            wioaReviewStatus: 'verified',
            wioaReviewedAt: new Date('2026-01-10'),
            wioaReviewNotes: 'Duplicate verified',
            wioaReviewedByUserId: 'admin-2',
            courseraEnrollmentApproved: true,
          }),
    });
    const preview = await buildMergePreview(tx, 'primary', 'secondary');
    const result = await executeMemberMerge(tx, 'primary', 'secondary', 'admin-1');
    const write = extras.calls.find((call) => call.startsWith('user.update({"where":{"id":"primary"}'));
    expect(write).toBeDefined();
    const { data } = JSON.parse(write!.slice('user.update('.length, -1));
    expect(data.wioaReviewStatus).not.toBe('verified');
    expect(data.wioaReviewedAt ?? null).toBeNull();
    expect(data.wioaReviewNotes ?? null).toBeNull();
    expect(preview.scalarFieldsToMerge).not.toContain('wioaReviewStatus');
    expect(result.mergedFields).toEqual(preview.scalarFieldsToMerge);
  });
});
