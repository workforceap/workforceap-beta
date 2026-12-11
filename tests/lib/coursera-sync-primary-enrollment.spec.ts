import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `syncUserFromB4B` must never take the primary `CourseEnrollment` away from
 * a staff assignment. Dashboard, training and xAPI credit follow that row, so
 * this runs the real sync and the real canonical writer
 * (`upsertEquivalentCourseEnrollment`) against an in-memory enrollment table.
 * Only Coursera, the mapping resolver and side-effect modules are mocked.
 */

type Row = {
  id: string;
  userId: string;
  programSlug: string;
  curriculumVersion: string;
  isPrimary: boolean;
};

const state = vi.hoisted(() => ({
  rows: [] as Row[],
  /** contentId → WAP program slug the resolver returns. */
  mapping: {} as Record<string, string>,
  reports: [] as Array<{
    contentId: string;
    lastActivity?: number;
    lastActivityAt?: number;
    overallProgress?: number;
  }>,
  calls: {
    updateMany: [] as unknown[],
    update: [] as Array<{ where: { id: string }; data: Record<string, unknown> }>,
    upsert: [] as unknown[],
    userUpdate: [] as unknown[],
  },
}));

const USER = 'user-1';
const ORG = 'org-1';

function matches(row: Row, where: Record<string, unknown>): boolean {
  if (where.userId !== undefined && row.userId !== where.userId) return false;
  if (where.isPrimary !== undefined && row.isPrimary !== where.isPrimary) return false;
  const slug = where.programSlug as { in?: string[] } | string | undefined;
  if (typeof slug === 'string' && row.programSlug !== slug) return false;
  if (slug && typeof slug === 'object' && slug.in && !slug.in.includes(row.programSlug)) return false;
  return true;
}

function assertSinglePrimary() {
  const primaries = state.rows.filter((row) => row.isPrimary);
  if (primaries.length > 1) throw new Error('partial unique index: two primary enrollments');
}

const db = {
  courseEnrollment: {
    findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
      state.rows.filter((row) => matches(row, where)).map((row) => ({ ...row })),
    ),
    updateMany: vi.fn(async (args: { where: Record<string, unknown>; data: Partial<Row> }) => {
      state.calls.updateMany.push(args);
      const hit = state.rows.filter((row) => matches(row, args.where));
      for (const row of hit) Object.assign(row, args.data);
      return { count: hit.length };
    }),
    update: vi.fn(async (args: { where: { id: string }; data: Partial<Row> }) => {
      state.calls.update.push(args as never);
      const row = state.rows.find((r) => r.id === args.where.id);
      if (!row) throw new Error(`no row ${args.where.id}`);
      Object.assign(row, args.data);
      assertSinglePrimary();
      return { ...row };
    }),
    upsert: vi.fn(
      async (args: {
        where: { userId_programSlug: { userId: string; programSlug: string } };
        create: Row;
        update: Partial<Row>;
      }) => {
        state.calls.upsert.push(args);
        const key = args.where.userId_programSlug;
        const existing = state.rows.find(
          (row) => row.userId === key.userId && row.programSlug === key.programSlug,
        );
        if (existing) {
          Object.assign(existing, args.update);
          assertSinglePrimary();
          return { ...existing };
        }
        const row: Row = {
          id: `ce-${state.rows.length + 1}`,
          userId: args.create.userId,
          programSlug: args.create.programSlug,
          curriculumVersion: args.create.curriculumVersion,
          isPrimary: Boolean(args.create.isPrimary),
        };
        state.rows.push(row);
        assertSinglePrimary();
        return { ...row };
      },
    ),
  },
  courseProgress: { count: vi.fn(async () => 0) },
  memberProgramProgress: { count: vi.fn(async () => 0) },
  user: {
    update: vi.fn(async (args: unknown) => {
      state.calls.userUpdate.push(args);
      return {};
    }),
  },
};

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn(async (_org: string, fn: (client: typeof db) => unknown) => fn(db)),
}));
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    courseProgress: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
  },
}));
vi.mock('@/lib/coursera/b4bClient', () => ({
  listPrograms: vi.fn(async () => ({ elements: [{ id: 'prog-1', name: 'Program' }] })),
  getEnrollmentReports: vi.fn(async () => ({ elements: state.reports })),
  getCourseGradebookReports: vi.fn(async () => ({ elements: [] })),
  fetchCourseraWithTransientRetry: vi.fn(),
}));
vi.mock('@/lib/coursera/canonicalMapping', () => ({
  loadCanonicalMappingsForCourseraIds: vi.fn(async () => ({ byCourseraCourseId: new Map() })),
}));
vi.mock('@/lib/coursera/curriculumMapping', () => ({
  loadCurriculumMappingsForCourseraIds: vi.fn(async () => ({})),
  resolveProviderCourseMappings: vi.fn(async ({ courseraCourseId }: { courseraCourseId: string }) => {
    const programSlug = state.mapping[courseraCourseId];
    return programSlug
      ? {
          status: 'mapped',
          targets: [{ programSlug, curriculumVersion: 'legacy-v1', courseSlug: `${courseraCourseId}-slug` }],
        }
      : { status: 'unmapped', targets: [] };
  }),
}));
vi.mock('@/lib/coursera/learningPathAttribution', () => ({
  matchLearningPathReport: vi.fn(() => null),
  withLearnedCollections: vi.fn(() => ({})),
  resolveReportCollection: vi.fn(() => null),
}));
vi.mock('@/lib/coursera/upsertMergedCourseProgress', () => ({
  upsertMergedCourseProgress: vi.fn(async () => undefined),
}));
vi.mock('@/lib/coursera/replayPendingXapi', () => ({
  replayUnresolvedXapiStatementsForIdentity: vi.fn(async () => ({
    replayed: 0,
    breakdown: { completedOk: 0, ignored: 0 },
  })),
}));
vi.mock('@/lib/coursera/learnerProgress', () => ({
  invalidateLearnerProgressCacheForEmail: vi.fn(),
}));
vi.mock('@/lib/member/courseProgress', () => ({
  refreshMemberProgramProgressRollup: vi.fn(async () => undefined),
}));
vi.mock('@/lib/analytics/track', () => ({
  getMilestonesCrossed: vi.fn(() => []),
  trackLearningMilestoneServer: vi.fn(),
}));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: vi.fn() }));
vi.mock('@/lib/diagnostics', () => ({ recordWorkflowDiagnostic: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit', () => ({ auditLog: vi.fn(async () => undefined) }));

import { CourseProgressStatus } from '@prisma/client';

import { syncUserFromB4B } from '@/lib/coursera/syncUserFromB4B';
import { upsertMergedCourseProgress } from '@/lib/coursera/upsertMergedCourseProgress';
import { recordWorkflowDiagnostic } from '@/lib/diagnostics';

// `program-b` has two Coursera courses, so it outranks `program-c` (one).
const PROGRAM_B = 'program-b';
const PROGRAM_C = 'program-c';

function seed(rows: Array<Pick<Row, 'programSlug' | 'isPrimary'>>) {
  state.rows = rows.map((row, index) => ({
    id: `seed-${index + 1}`,
    userId: USER,
    curriculumVersion: 'legacy-v1',
    ...row,
  }));
}

function courseraActivity(programs: Record<string, number>) {
  state.mapping = {};
  state.reports = [];
  let activity = 1_700_000_000_000;
  for (const [programSlug, count] of Object.entries(programs)) {
    for (let i = 0; i < count; i += 1) {
      const contentId = `${programSlug}-course-${i}`;
      state.mapping[contentId] = programSlug;
      state.reports.push({ contentId, lastActivity: (activity += 1) });
    }
  }
}

function sync(existingEnrolledProgram: string | null) {
  return syncUserFromB4B({
    email: 'learner@example.com',
    wapUserId: USER,
    orgId: ORG,
    enrolledByAdmin: null,
    existingEnrolledProgram,
  });
}

const primaries = () => state.rows.filter((row) => row.isPrimary).map((row) => row.programSlug);

function expectNoPrimaryDemotion() {
  expect(state.calls.updateMany).toEqual([]);
  for (const call of state.calls.update) expect(call.data).not.toHaveProperty('isPrimary');
}

beforeEach(() => {
  state.calls = { updateMany: [], update: [], upsert: [], userUpdate: [] };
  vi.mocked(recordWorkflowDiagnostic).mockClear();
  vi.mocked(upsertMergedCourseProgress).mockClear();
});

describe('syncUserFromB4B keeps an existing primary enrollment', () => {
  it('does not demote a primary that is also a losing Coursera candidate', async () => {
    // enrolledProgram = A, primary enrollment = C, Coursera ranks B over C.
    seed([{ programSlug: PROGRAM_C, isPrimary: true }]);
    courseraActivity({ [PROGRAM_B]: 2, [PROGRAM_C]: 1 });

    const result = await sync('program-a');

    expectNoPrimaryDemotion();
    expect(primaries()).toEqual([PROGRAM_C]);
    expect(state.rows.find((row) => row.programSlug === PROGRAM_B)?.isPrimary).toBe(false);
    expect(result.mapped.primaryProgramSlug).toBe(PROGRAM_C);
    expect(state.calls.userUpdate).toEqual([]);
  });

  it('does not steal the primary when enrolledProgram is null', async () => {
    seed([{ programSlug: PROGRAM_C, isPrimary: true }]);
    courseraActivity({ [PROGRAM_B]: 2 });

    const result = await sync(null);

    expectNoPrimaryDemotion();
    expect(primaries()).toEqual([PROGRAM_C]);
    expect(result.mapped.primaryProgramSlug).toBe(PROGRAM_C);
    // The pointer is not filled with a program that disagrees with the primary.
    expect(state.calls.userUpdate).toEqual([]);
    expect(recordWorkflowDiagnostic).toHaveBeenCalledWith(
      expect.objectContaining({ workflow: 'coursera_sync_program_mismatch' }),
    );
  });

  it('does not demote a null-pointer primary that is a losing Coursera candidate', async () => {
    seed([{ programSlug: PROGRAM_C, isPrimary: true }]);
    courseraActivity({ [PROGRAM_B]: 2, [PROGRAM_C]: 1 });

    await sync(null);

    expectNoPrimaryDemotion();
    expect(primaries()).toEqual([PROGRAM_C]);
  });

  it('keeps the staff primary when only the pointer disagrees', async () => {
    seed([{ programSlug: PROGRAM_C, isPrimary: true }]);
    courseraActivity({ [PROGRAM_C]: 1 });

    await sync('program-a');

    expectNoPrimaryDemotion();
    expect(primaries()).toEqual([PROGRAM_C]);
  });

  it('makes no program primary on a pointer mismatch with no primary enrollment', async () => {
    seed([]);
    courseraActivity({ [PROGRAM_B]: 1 });

    const result = await sync('program-a');

    expect(state.calls.updateMany).toEqual([]);
    expect(primaries()).toEqual([]);
    expect(state.rows.map((row) => row.programSlug)).toEqual([PROGRAM_B]);
    expect(result.mapped.primaryProgramSlug).toBeNull();
  });

  it('still seeds a primary and fills the pointer for a member with neither', async () => {
    seed([]);
    courseraActivity({ [PROGRAM_B]: 2, [PROGRAM_C]: 1 });

    const result = await sync(null);

    expect(primaries()).toEqual([PROGRAM_B]);
    expect(result.mapped.primaryProgramSlug).toBe(PROGRAM_B);
    expect(state.calls.userUpdate).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ enrolledProgram: PROGRAM_B }) }),
    ]);
  });

  it('treats a retired alias of the pointer as a match', async () => {
    seed([]);
    courseraActivity({ 'comptia-a-professional-certificate': 1 });

    const result = await sync('comptia-a-plus');

    expect(primaries()).toEqual(['comptia-a-professional-certificate']);
    expect(result.mapped.primaryProgramSlug).toBe('comptia-a-professional-certificate');
    expect(state.calls.userUpdate).toEqual([]);
  });

  it('ranks tied programs by documented lastActivityAt when lastActivity is absent', async () => {
    seed([]);
    state.mapping = {
      'program-b-course-0': PROGRAM_B,
      'program-c-course-0': PROGRAM_C,
    };
    state.reports = [
      { contentId: 'program-b-course-0', lastActivityAt: 1_700_000_000_000 },
      { contentId: 'program-c-course-0', lastActivityAt: 1_800_000_000_000 },
    ];

    const result = await sync(null);

    expect(primaries()).toEqual([PROGRAM_C]);
    expect(result.mapped.primaryProgramSlug).toBe(PROGRAM_C);
  });

  it('promotes a 0% enrollment report with only lastActivityAt to IN_PROGRESS', async () => {
    seed([]);
    state.mapping = { 'program-c-course-0': PROGRAM_C };
    state.reports = [
      {
        contentId: 'program-c-course-0',
        lastActivityAt: 1_715_000_000_000,
        overallProgress: 0,
      },
    ];

    await sync(null);

    expect(upsertMergedCourseProgress).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        merged: expect.objectContaining({
          status: CourseProgressStatus.IN_PROGRESS,
          lastActivityAt: new Date(1_715_000_000_000),
        }),
      }),
    );
  });
});

describe('syncUserFromB4B course activity', () => {
  it('stores the documented lastActivityAt field, not only the legacy lastActivity', async () => {
    // A report carrying only Coursera's documented field used to persist
    // CourseProgress.lastActivityAt = null, so every inactivity check treated
    // an active learner as idle.
    seed([]);
    const activityAt = Date.UTC(2026, 11, 2, 15, 0, 0);
    state.mapping = { 'program-b-course-0': PROGRAM_B };
    state.reports = [{ contentId: 'program-b-course-0', lastActivityAt: activityAt }];
    vi.mocked(upsertMergedCourseProgress).mockClear();

    await sync(null);

    const call = vi.mocked(upsertMergedCourseProgress).mock.calls[0];
    expect(call).toBeDefined();
    const merged = (call![1] as { merged: { lastActivityAt: Date | null } }).merged;
    expect(merged.lastActivityAt?.getTime()).toBe(activityAt);
  });
});
