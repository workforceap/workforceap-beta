import { Prisma, type CourseProgressStatus, type User } from '@prisma/client';

import { memberReportedFactors } from '@/lib/member/counselorEscalation';
import { getLevelForPoints } from '@/lib/member/pointsConfig';
import { interactiveTransactionsGuaranteed } from '@/lib/db/transactionPolicy';
import { MAX_ASSESSMENT_ATTEMPTS } from '@/lib/assessment/attempts';
import { withTenantScope } from '@/lib/tenant/withTenantScope';
import { normalizeRoleName, ROLE_PRECEDENCE } from '@/lib/auth/roleAccess';
import { nextCourseraEnrollmentApprovedForMerge } from './courseraConsentGate';
import {
  MEMBER_MERGE_PREVIEW_ONLY,
  MEMBER_MERGE_REPOINT_PLAN,
  type CollisionResolution,
  type RepointSpec,
  type StrandedImpact,
  type StrengthColumn,
} from './memberMergeRepointPlan';

type TxClient = Prisma.TransactionClient;

async function loadMergePair(tx: TxClient, primaryId: string, secondaryId: string) {
  const select = {
    id: true, role: true, isMinor: true, parentalConsentGiven: true, parentalConsentDate: true,
    parentGuardianName: true, parentGuardianEmail: true, parentGuardianPhone: true,
  } as const;
  const [primary, secondary, primaryProfile, secondaryProfile] = await Promise.all([
    tx.user.findUnique({ where: { id: primaryId } }),
    tx.user.findUnique({
      where: { id: secondaryId },
      include: { _count: { select: { subgroupLeaderRows: true, subgroupsLed: true, chaptersLed: true } } },
    }),
    tx.profile.findUnique({ where: { userId: primaryId }, select }),
    tx.profile.findUnique({ where: { userId: secondaryId }, select }),
  ]);
  if (!primary || !secondary) throw new Error('One or both members not found');

  const profileToMove = primaryProfile ? null : secondaryProfile;
  const consentLift = primaryProfile && secondaryProfile && guardianConsentLift(primaryProfile, secondaryProfile);
  // A default adult profile is not evidence against a minor flag on the other account.
  const profileUpdate = consentLift ?? (primaryProfile && !primaryProfile.isMinor && secondaryProfile?.isMinor
    ? { isMinor: true } : null);
  const survivingProfile = primaryProfile ? { ...primaryProfile, ...profileUpdate } : profileToMove;
  // Rank the accounts before repointing their history, but copy the winner's live state, not its snapshot.
  const { review, lastStaffDecision } = await wioaReviewForMerge(tx, primary, secondary);
  // Match the repoint plan: only an exact programSlug collision leaves a row on the duplicate.
  const enrollments = await withTenantScope(primary.organizationId, (db) => db.courseEnrollment.findMany({
    where: { userId: { in: [primaryId, secondaryId] } },
    select: { userId: true, programSlug: true, enrolledByAdminId: true },
  }), tx);
  const held = new Set(enrollments.filter((row) => row.userId === primaryId).map((row) => row.programSlug));
  const incomingAdminAssignment = enrollments.some((row) =>
    row.userId === secondaryId && row.enrolledByAdminId !== null && !held.has(row.programSlug),
  );
  const seat = nextCourseraEnrollmentApprovedForMerge({
    primaryApproved: primary.courseraEnrollmentApproved,
    secondaryApproved: secondary.courseraEnrollmentApproved,
    incomingAdminAssignment,
    profile: survivingProfile,
    review: { wioaReviewStatus: review.wioaReviewStatus, lastStaffDecision },
  });
  return { primary, secondary, profileToMove, profileUpdate, review, seat };
}

type MergePair = Awaited<ReturnType<typeof loadMergePair>>;

function mergeCourseraApprovalScalars({ primary, secondary, seat }: MergePair) {
  if (!seat.approved) {
    return {
      courseraEnrollmentApproved: false,
      courseraEnrollmentApprovedAt: seat.clearStamps ? null : primary.courseraEnrollmentApprovedAt,
      courseraEnrollmentApprovedById: seat.clearStamps ? null : primary.courseraEnrollmentApprovedById,
    };
  }
  return {
    courseraEnrollmentApproved: true,
    courseraEnrollmentApprovedAt: primary.courseraEnrollmentApprovedAt ?? secondary.courseraEnrollmentApprovedAt,
    courseraEnrollmentApprovedById: primary.courseraEnrollmentApprovedById ?? secondary.courseraEnrollmentApprovedById,
  };
}

// Match loadLastWioaStaffDecision, but keep the time for comparing the two accounts.
const WIOA_DECISIONS = ['verified', 'needs_info', 'not_eligible'];

async function latestWioaDecision(tx: TxClient, user: User) {
  const snapshot = await tx.wioaReviewSnapshot.findFirst({
    where: {
      userId: user.id, organizationId: user.organizationId,
      source: 'wioa_review', decision: { in: WIOA_DECISIONS },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { decision: true, createdAt: true },
  });
  if (snapshot) return snapshot;
  // Older decisions predate snapshots. A queue state alone is not a decision.
  if (!user.wioaReviewStatus || !WIOA_DECISIONS.includes(user.wioaReviewStatus)) return null;
  return { decision: user.wioaReviewStatus, createdAt: user.wioaReviewedAt };
}

function isOpenResubmission(
  user: User,
  staffDecision: { decision: string; createdAt: Date | null } | null,
): boolean {
  return Boolean(
    staffDecision
    && (user.wioaReviewStatus === 'pending' || user.wioaReviewStatus === 'in_review'),
  );
}

async function wioaReviewForMerge(tx: TxClient, primary: User, secondary: User) {
  const [p, s] = await Promise.all([latestWioaDecision(tx, primary), latestWioaDecision(tx, secondary)]);
  const primaryReview = { review: primary, lastStaffDecision: p?.decision ?? null };
  const secondaryReview = { review: secondary, lastStaffDecision: s?.decision ?? null };
  let picked = primaryReview;
  if (!p && !s) picked = primary.wioaReviewStatus ? primaryReview : secondaryReview;
  else if (!p) picked = secondaryReview;
  else if (!s) picked = primaryReview;
  else {
    const primaryTime = p.createdAt?.getTime();
    const secondaryTime = s.createdAt?.getTime();
    if (primaryTime !== undefined && secondaryTime !== undefined && primaryTime !== secondaryTime) {
      picked = secondaryTime > primaryTime ? secondaryReview : primaryReview;
    } else if (p.decision !== s.decision) {
      picked = WIOA_DECISIONS.indexOf(s.decision) > WIOA_DECISIONS.indexOf(p.decision) ? secondaryReview : primaryReview;
    } else {
      // Equal approvals must not reopen a pending resubmission.
      picked = primary.wioaReviewStatus === 'verified' && secondary.wioaReviewStatus !== 'verified'
        ? secondaryReview
        : primaryReview;
    }
  }
  // Snapshot time is the last staff decision, not the live queue. A newer
  // verified snapshot on the duplicate would otherwise stamp the survivor's
  // unreviewed screening as already verified.
  if (isOpenResubmission(primary, p) && picked.review.id !== primary.id) {
    return { review: primary, lastStaffDecision: picked.lastStaffDecision };
  }
  return picked;
}

function scalarMergeData(pair: MergePair) {
  const { primary, secondary, review } = pair;
  const courseraMerged = mergeCourseraApprovalScalars(pair);
  const scalarFieldDefs: Array<{ key: string; merge: (p: User, s: User) => unknown }> = [
    { key: 'phone', merge: (p, s) => p.phone ?? s.phone },
    { key: 'programInterest', merge: (p, s) => p.programInterest ?? s.programInterest },
    { key: 'enrolledProgram', merge: (p, s) => p.enrolledProgram ?? s.enrolledProgram },
    { key: 'enrolledAt', merge: (p, s) => p.enrolledAt ?? s.enrolledAt },
    { key: 'interviewEligible', merge: (p, s) => p.interviewEligible || s.interviewEligible },
    { key: 'interviewRequestedAt', merge: (p, s) => p.interviewRequestedAt ?? s.interviewRequestedAt },
    { key: 'interviewCompletedAt', merge: (p, s) => p.interviewCompletedAt ?? s.interviewCompletedAt },
    { key: 'onboardingCompletedAt', merge: (p, s) => p.onboardingCompletedAt ?? s.onboardingCompletedAt },
    { key: 'workspaceEmail', merge: (p, s) => p.workspaceEmail ?? s.workspaceEmail },
    { key: 'wioaQualificationJson', merge: (p, s) => p.wioaQualificationJson ?? s.wioaQualificationJson },
    { key: 'careerRecommendationJson', merge: (p, s) => p.careerRecommendationJson ?? s.careerRecommendationJson },
    { key: 'coursesCompleted', merge: (p, s) => p.coursesCompleted ?? s.coursesCompleted },
    { key: 'pipelineBoardStage', merge: (p, s) => p.pipelineBoardStage ?? s.pipelineBoardStage },
    { key: 'programChangedAt', merge: (p, s) => p.programChangedAt ?? s.programChangedAt },
    { key: 'onboardingPortal', merge: (p, s) => p.onboardingPortal ?? s.onboardingPortal },
    { key: 'tourCompletedAt', merge: (p, s) => p.tourCompletedAt ?? s.tourCompletedAt },
    { key: 'workspaceEmailProvisioned', merge: (p, s) => p.workspaceEmailProvisioned || s.workspaceEmailProvisioned },
    { key: 'needsComputerSupportFollowUp', merge: (p, s) => p.needsComputerSupportFollowUp || s.needsComputerSupportFollowUp },
    { key: 'staleTrainingDetectedAt', merge: (p, s) => p.staleTrainingDetectedAt ?? s.staleTrainingDetectedAt },
    { key: 'lastCourseraAutoSyncAt', merge: (p, s) => p.lastCourseraAutoSyncAt ?? s.lastCourseraAutoSyncAt },
    { key: 'lastLoginAt', merge: (p, s) => p.lastLoginAt ?? s.lastLoginAt },
  ];

  const updateData: Record<string, unknown> = {};
  for (const { key, merge } of scalarFieldDefs) {
    const value = merge(primary, secondary);
    if (value !== null && value !== undefined && value !== primary[key as keyof User]) {
      updateData[key] = value;
    }
  }
  for (const key of [
    'courseraEnrollmentApproved',
    'courseraEnrollmentApprovedAt',
    'courseraEnrollmentApprovedById',
  ] as const) {
    const value = courseraMerged[key];
    if (value !== primary[key]) {
      updateData[key] = value;
    }
  }

  // Include nulls: a missing note or reviewer on the winning decision must clear the older one.
  for (const key of ['wioaReviewStatus', 'wioaReviewedAt', 'wioaReviewedByUserId', 'wioaReviewNotes'] as const) {
    if (review[key]?.valueOf() !== primary[key]?.valueOf()) updateData[key] = review[key];
  }
  return { ...updateData, ...assessmentMergeData(primary, secondary) };
}

export interface MergeConflict {
  field: string;
  primaryValue: unknown;
  secondaryValue: unknown;
  message: string;
}

export interface MergePreview {
  primary: Pick<User, 'id' | 'fullName' | 'email' | 'phone' | 'enrolledProgram' | 'assessmentCompleted'>;
  secondary: Pick<User, 'id' | 'fullName' | 'email' | 'phone' | 'enrolledProgram' | 'assessmentCompleted'>;
  conflicts: MergeConflict[];
  /**
   * Rows the secondary holds, and what will actually happen to each group.
   * `count` is unchanged (every row on the secondary). `moving` and
   * `keptOnSecondary` split it: a row whose unique key the primary already
   * holds stays on the merged-away account instead of taking the merge down
   * with a duplicate-key abort, and the admin is told so before they confirm.
   */
  relationsToRepoint: {
    model: string;
    field: string;
    count: number;
    moving: number;
    keptOnSecondary: number;
    /**
     * Present only when rows will actually be left behind AND that is worth
     * naming. `weight: 'review'` means a human must decide which record is
     * real — placement, which the product exists to produce.
     */
    stranded?: StrandedImpact;
    /**
     * True for relations the preview counts but the merge never repoints,
     * because a merge whose secondary owns Coursera data is refused outright.
     * Rendering them like movable rows overstates what the merge will do.
     */
    blocked?: boolean;
  }[];
  /**
   * What the merge will do to the Points tile. The counter is recomputed from
   * the ledger, so a merge can move it a long way — and a level with it.
   * Without this the member's total changed with no disclosure anywhere the
   * admin could see before confirming.
   */
  points: {
    primaryTotal: number;
    mergedTotal: number;
    primaryLevel: string;
    mergedLevel: string;
    changes: boolean;
  };
  scalarFieldsToMerge: string[];
  seatApprovalRemoved: boolean;
}

export interface MergeResult {
  primaryId: string;
  secondaryId: string;
  repointed: string[];
  mergedFields: string[];
}

/** Stable JSON comparison also handles answer objects with different key order. */
function assessmentJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
}

function assessmentResult(user: User): Prisma.JsonObject {
  return {
    score: user.assessmentScore,
    scorePct: user.assessmentScorePct,
    answers: user.assessmentAnswers,
    programInterest: user.programInterest,
    completedAt: user.assessmentCompletedAt?.toISOString() ?? null,
  };
}

/** Missing dates or equal scores alone do not establish a shared attempt. */
function assessmentAttemptIdentity(value: Prisma.JsonValue): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.completedAt === 'string' && Number.isFinite(Date.parse(value.completedAt))) {
    return assessmentJson({
      completedAt: new Date(value.completedAt).toISOString(),
      score: value.score ?? null,
      scorePct: value.scorePct ?? null,
      answers: value.answers ?? null,
      programInterest: value.programInterest ?? null,
    });
  }
  return typeof value.legacyDiagnosticId === 'string' ? `legacy:${value.legacyDiagnosticId}` : null;
}

function assessmentEvidence(user: User) {
  const history = Array.isArray(user.assessmentHistory) ? user.assessmentHistory : [];
  const known: Prisma.JsonValue[] = [];
  const identities = new Set<string>();
  const add = (entry: Prisma.JsonValue) => {
    const identity = assessmentAttemptIdentity(entry);
    if (identity && identities.has(identity)) return;
    if (identity) identities.add(identity);
    known.push(entry);
  };
  for (const entry of history) add(entry);
  let currentArchived = false;
  if (user.assessmentCompleted) {
    const current = assessmentResult(user);
    // Authorization archives the still-official result. Its request timestamp
    // also proves that relationship when a legacy result has no completion date.
    currentArchived = Boolean(user.assessmentRetakeRequestedAt && history.some((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      return typeof entry.requestedAt === 'string'
        && Date.parse(entry.requestedAt) === user.assessmentRetakeRequestedAt!.getTime()
        && assessmentJson(Object.fromEntries(Object.keys(current).map((key) => [key, entry[key] ?? null]))) === assessmentJson(current);
    }));
    if (!currentArchived) add(current);
  }
  return { history, identities, currentArchived, count: Math.max(user.assessmentAttemptCount, known.length) };
}

/** Merge policy and preview share the same attempt accounting and result bundle. */
function assessmentMergeData(primary: User, secondary: User): Record<string, unknown> {
  const p = assessmentEvidence(primary);
  const s = assessmentEvidence(secondary);
  const shared = [...p.identities].filter((identity) => s.identities.has(identity)).length;
  const count = p.count + s.count - shared;
  const official = primary.assessmentCompleted ? primary : secondary.assessmentCompleted ? secondary : null;
  const history: Prisma.JsonValue[] = [];
  const historyIdentities = new Set<string>();
  const archive = (entry: Prisma.JsonValue) => {
    const identity = assessmentAttemptIdentity(entry);
    if (identity && historyIdentities.has(identity)) return;
    if (identity) historyIdentities.add(identity);
    history.push(entry);
  };
  for (const entry of [...p.history, ...s.history]) archive(entry);
  if (primary.assessmentCompleted && secondary.assessmentCompleted && !s.currentArchived) {
    const displaced = assessmentResult(secondary);
    if (assessmentAttemptIdentity(displaced) !== assessmentAttemptIdentity(assessmentResult(primary))
      || assessmentAttemptIdentity(displaced) === null) {
      archive({ ...displaced, sourceMemberId: secondary.id });
    }
  }
  const values: Record<string, unknown> = {
    assessmentAttemptCount: count,
    assessmentHistory: history,
    assessmentRetakeRequestedAt: count > 0 && count < MAX_ASSESSMENT_ATTEMPTS
      ? primary.assessmentRetakeRequestedAt ?? secondary.assessmentRetakeRequestedAt
      : null,
  };
  // Keep one complete official result, including nulls; filling its individual
  // gaps from another attempt would invent an answer/score combination.
  Object.assign(values, {
    assessmentCompleted: primary.assessmentCompleted || secondary.assessmentCompleted,
    assessmentCompletedAt: official ? official.assessmentCompletedAt : primary.assessmentCompletedAt ?? secondary.assessmentCompletedAt,
    assessmentScore: official ? official.assessmentScore : primary.assessmentScore ?? secondary.assessmentScore,
    assessmentScorePct: official ? official.assessmentScorePct : primary.assessmentScorePct ?? secondary.assessmentScorePct,
    assessmentAnswers: official ? official.assessmentAnswers : primary.assessmentAnswers ?? secondary.assessmentAnswers,
  });
  return Object.fromEntries(Object.entries(values).filter(([key, value]) =>
    assessmentJson(value) !== assessmentJson(primary[key as keyof User]),
  ));
}

const STATUS_RANK: Record<CourseProgressStatus, number> = {
  NOT_STARTED: 0,
  IN_PROGRESS: 1,
  COMPLETED: 2,
};

/** Prisma delegate shape the repoint planner needs from a transaction client. */
type RepointDelegate = {
  count: (args: { where: Record<string, unknown> }) => Promise<number>;
  findMany: (args: { where: Record<string, unknown>; select: Record<string, true> }) => Promise<Array<Record<string, unknown>>>;
  updateMany: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<{ count: number }>;
  update: (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => Promise<unknown>;
};

const KEEP_PRIMARY: CollisionResolution = { strategy: 'keepPrimary' };

export function resolutionFor(spec: RepointSpec): CollisionResolution {
  return spec.resolution ?? KEEP_PRIMARY;
}

/** Comparable value for one strength column. `null` means "has nothing here". */
function strengthOf(column: StrengthColumn, row: Record<string, unknown>): number | null {
  const value = row[column.column];
  switch (column.kind) {
    case 'boolean':
      return value === true ? 1 : 0;
    case 'number':
      return typeof value === 'number' ? value : null;
    case 'date': {
      if (value instanceof Date) return value.getTime();
      if (typeof value === 'string') {
        const parsed = Date.parse(value);
        return Number.isNaN(parsed) ? null : parsed;
      }
      return null;
    }
    case 'rank': {
      const index = column.order.indexOf(String(value));
      // A value outside the declared order never wins: an unrecognised status
      // is not evidence of strength.
      return index === -1 ? null : index;
    }
  }
}

/**
 * True when the secondary's row carries strictly more than the primary's, on
 * the first declared column that distinguishes them. Same shape as the
 * long-standing `courseProgress` rule: a row that is ahead wins, and ties or
 * unknowns leave the primary's row alone.
 */
export function secondaryIsStronger(
  rankBy: StrengthColumn[],
  primaryRow: Record<string, unknown>,
  secondaryRow: Record<string, unknown>,
): boolean {
  for (const column of rankBy) {
    const primaryValue = strengthOf(column, primaryRow);
    const secondaryValue = strengthOf(column, secondaryRow);
    if (primaryValue === secondaryValue) continue;
    if (secondaryValue === null) return false;
    if (primaryValue === null) return true;
    return secondaryValue > primaryValue;
  }
  return false;
}

function repointDelegate(tx: TxClient, model: string): RepointDelegate {
  const delegate = (tx as unknown as Record<string, RepointDelegate | undefined>)[model];
  if (!delegate) {
    // memberMergeRepointPlan.test.ts proves every planned model is a real
    // delegate, so this can only fire if the plan and the client disagree.
    throw new Error(`Member merge plan names "${model}", which is not a Prisma model.`);
  }
  return delegate;
}

/** "New Co, Engineer, 1 Jun 2026" — enough for an admin to tell two records apart. */
function describeRow(columns: string[], row: Record<string, unknown> | undefined): string {
  if (!row) return 'none';
  const parts = columns
    .map((column) => {
      const value = row[column];
      if (value === null || value === undefined || value === '') return null;
      if (value instanceof Date) {
        return value.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
      }
      return String(value);
    })
    .filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(', ') : 'no details recorded';
}

/** Stable identity for a unique-key tuple, so two rows can be compared in JS. */
function uniqueKeyOf(columns: string[], row: Record<string, unknown>): string {
  return JSON.stringify(columns.map((column) => {
    const value = row[column];
    return value instanceof Date ? value.toISOString() : value;
  }));
}

export type RepointOutcome = {
  /** Rows moved onto the primary. */
  moved: number;
  /**
   * Rows left on the merged-away account because the primary already holds a
   * row with the same unique key. Nothing is deleted: the secondary is
   * soft-deleted, so the row stays recoverable.
   */
  keptOnSecondary: number;
  /**
   * Colliding rows where the secondary's was stronger and its values were
   * lifted onto the primary's row, so nothing the member had is revoked.
   */
  lifted: number;
};

/**
 * Work out which of the secondary's rows can move, then move exactly those.
 *
 * The naive `updateMany` this replaces let PostgreSQL discover duplicates,
 * which is fatal rather than recoverable: a duplicate key aborts the whole
 * transaction, and because the old caller swallowed the error every later
 * statement failed with `25P02` and the merge died naming an unrelated table.
 * The overlap is computed here instead, and it is usually empty — two reads
 * and the same single `updateMany` as before.
 */
export async function repointRelation(
  tx: TxClient,
  spec: RepointSpec,
  primaryId: string,
  secondaryId: string,
): Promise<RepointOutcome> {
  const delegate = repointDelegate(tx, spec.model);
  const moveAll = async (extraWhere: Record<string, unknown> = {}) => {
    const { count } = await delegate.updateMany({
      where: { [spec.field]: secondaryId, ...extraWhere },
      data: { [spec.field]: primaryId },
    });
    return count;
  };

  // No unique constraint touches this column, so no row can collide.
  if (!spec.uniqueWith) {
    return { moved: await moveAll(), keptOnSecondary: 0, lifted: 0 };
  }

  // Unique on the column alone: the secondary can hold at most one row, and it
  // collides exactly when the primary already holds one.
  if (spec.uniqueWith.length === 0) {
    const [secondaryCount, primaryCount] = await Promise.all([
      delegate.count({ where: { [spec.field]: secondaryId } }),
      delegate.count({ where: { [spec.field]: primaryId } }),
    ]);
    if (secondaryCount === 0) return { moved: 0, keptOnSecondary: 0, lifted: 0 };
    if (primaryCount > 0) {
      if (resolutionFor(spec).strategy === 'requireDecision') {
        throw new Error(
          `Member merge needs a human decision on ${spec.model}: both members hold a row and only one can survive. ` +
        `Resolve the duplicate on that record first, then merge.`,
        );
      }
      return { moved: 0, keptOnSecondary: secondaryCount, lifted: 0 };
    }
    return { moved: await moveAll(), keptOnSecondary: 0, lifted: 0 };
  }

  const columns = spec.uniqueWith;
  const resolution = resolutionFor(spec);
  // A preferStronger relation needs the comparable columns too, not just the key.
  const extraColumns =
    resolution.strategy === 'preferStronger'
      ? [...new Set([...resolution.rankBy.map((entry) => entry.column), ...resolution.copy])]
      : [];
  // `id` only where it is actually used, and only where it exists: the
  // preferStronger update addresses the primary's row by id, while `userRole`
  // has a compound primary key and no id column at all.
  const select = Object.fromEntries(
    [...columns, ...extraColumns, ...(resolution.strategy === 'preferStronger' ? ['id'] : [])].map(
      (column) => [column, true as const],
    ),
  );
  const secondaryRows = await delegate.findMany({ where: { [spec.field]: secondaryId }, select });
  if (secondaryRows.length === 0) return { moved: 0, keptOnSecondary: 0, lifted: 0 };

  const primaryRows = await delegate.findMany({ where: { [spec.field]: primaryId }, select });
  const primaryByKey = new Map(primaryRows.map((row) => [uniqueKeyOf(columns, row), row]));
  const colliding = secondaryRows.filter((row) => primaryByKey.has(uniqueKeyOf(columns, row)));
  if (colliding.length === 0) {
    return { moved: await moveAll(), keptOnSecondary: 0, lifted: 0 };
  }

  // Two distinct real-world records where only one can survive. Refusing is
  // the point: `checkMergeConflicts` raises this before an admin confirms, and
  // this throw is the backstop if the executor is ever called without it.
  if (resolution.strategy === 'requireDecision') {
    throw new Error(
      `Member merge needs a human decision on ${spec.model}: both members hold a row and only one can survive. ` +
        `Resolve the duplicate on that record first, then merge.`,
    );
  }

  let lifted = 0;
  if (resolution.strategy === 'preferStronger') {
    // Lift the better values onto the primary's row. Nothing is deleted and
    // nothing the member earned is revoked; the duplicate row simply stays on
    // the archived account as a record of where the values came from.
    for (const secondaryRow of colliding) {
      const primaryRow = primaryByKey.get(uniqueKeyOf(columns, secondaryRow));
      if (!primaryRow) continue;
      if (!secondaryIsStronger(resolution.rankBy, primaryRow, secondaryRow)) continue;
      await delegate.update({
        where: { id: primaryRow.id },
        data: Object.fromEntries(resolution.copy.map((column) => [column, secondaryRow[column]])),
      });
      lifted += 1;
    }
  }

  // The exclusion list is the size of the OVERLAP, not of either member's
  // rows, so it stays small even when both sides have thousands.
  const moved = await moveAll({
    NOT: colliding.map((row) => Object.fromEntries(columns.map((column) => [column, row[column]]))),
  });
  return { moved, keptOnSecondary: colliding.length, lifted };
}

/**
 * Read-only twin of {@link repointRelation}: what the merge would do, without
 * doing it. Sharing the plan (and the collision rule) is what keeps the
 * preview honest.
 */
export async function previewRepoint(
  tx: TxClient,
  spec: RepointSpec,
  primaryId: string,
  secondaryId: string,
): Promise<{ count: number; moving: number; keptOnSecondary: number }> {
  const delegate = repointDelegate(tx, spec.model);
  const count = await delegate.count({ where: { [spec.field]: secondaryId } });
  if (count === 0 || !spec.uniqueWith) {
    return { count, moving: count, keptOnSecondary: 0 };
  }
  if (spec.uniqueWith.length === 0) {
    const primaryCount = await delegate.count({ where: { [spec.field]: primaryId } });
    return primaryCount > 0
      ? { count, moving: 0, keptOnSecondary: count }
      : { count, moving: count, keptOnSecondary: 0 };
  }
  const columns = spec.uniqueWith;
  const select = Object.fromEntries(columns.map((column) => [column, true as const]));
  const [secondaryRows, primaryRows] = await Promise.all([
    delegate.findMany({ where: { [spec.field]: secondaryId }, select }),
    delegate.findMany({ where: { [spec.field]: primaryId }, select }),
  ]);
  const primaryKeys = new Set(primaryRows.map((row) => uniqueKeyOf(columns, row)));
  const keptOnSecondary = secondaryRows.filter((row) => primaryKeys.has(uniqueKeyOf(columns, row))).length;
  return { count, moving: count - keptOnSecondary, keptOnSecondary };
}

/**
 * Says what went wrong without pretending to know that it was a constraint.
 *
 * The blanket `catch` this replaces labelled every failure
 * "constraint conflict", including two Prisma validation errors for columns
 * that do not exist — which is precisely why those two went unnoticed. It also
 * continued after a duplicate-key error had already aborted the transaction,
 * turning a diagnosable fault into a `25P02` on an unrelated statement.
 */
function describeRepointFailure(spec: RepointSpec, error: unknown): string {
  const where = `${spec.model}.${spec.field}`;
  if (error instanceof Prisma.PrismaClientValidationError) {
    return `Member merge cannot repoint ${where}: the plan does not match the Prisma schema (validation error). This is a code fault, not a data conflict.`;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002') {
      return `Member merge hit a duplicate key repointing ${where}, which the collision planner should have prevented. The transaction is aborted and the merge has rolled back.`;
    }
    if (error.code === 'P2034' || error.code === 'P2028') {
      return `Member merge lost its transaction repointing ${where} (Prisma ${error.code}). Nothing was committed; retry the merge.`;
    }
    return `Member merge failed repointing ${where} (Prisma ${error.code}).`;
  }
  // The message matters here: a 25P02 arrives as a plain error, and without it
  // the only clue that the transaction is already dead lives on `.cause`,
  // which the API route drops.
  const detail = error instanceof Error && error.message ? ` — ${error.message}` : '';
  return `Member merge failed repointing ${where}${detail}.`;
}

/**
 * Stage A deliberately blocks merging a member that owns any Coursera raw or
 * identity rows. Raw writers and guarded mapping flows take FOR SHARE on the
 * target user after their identity advisory lock; this deterministic FOR
 * UPDATE lock therefore makes the absence check stable until the merge
 * transaction soft-deletes the secondary member.
 */
export async function assertNoCourseraOwnershipForMemberMerge(
  tx: TxClient,
  primaryId: string,
  secondaryId: string,
  expectedOrganizationId: string,
): Promise<void> {
  const lockedUsers = await tx.$queryRaw<Array<{
    id: string;
    organizationId: string;
    deletedAt: Date | null;
  }>>(Prisma.sql`
    SELECT
      merge_user.id,
      merge_user.organization_id AS "organizationId",
      merge_user.deleted_at AS "deletedAt"
    FROM users AS merge_user
    WHERE merge_user.id IN (${Prisma.join([primaryId, secondaryId])})
    ORDER BY merge_user.id
    FOR UPDATE
  `);

  const expectedUserIds = new Set([primaryId, secondaryId]);
  if (
    lockedUsers.length !== 2
    || lockedUsers.some(
      (user) =>
        !expectedUserIds.has(user.id)
        || user.deletedAt !== null
        || user.organizationId !== expectedOrganizationId,
    )
  ) {
    throw new Error('Member merge users changed or are outside the expected organization');
  }

  const ownership = await tx.$queryRaw<Array<{ source: string }>>(Prisma.sql`
    SELECT ownership.source
    FROM (
      SELECT 'course'::text AS source
      FROM coursera_course_progress
      WHERE user_id = ${secondaryId}
      UNION ALL
      SELECT 'badge'::text AS source
      FROM coursera_badge_progress
      WHERE user_id = ${secondaryId}
      UNION ALL
      SELECT 'mapping'::text AS source
      FROM coursera_identity_mappings
      WHERE user_id = ${secondaryId}
    ) AS ownership
    LIMIT 1
  `);

  if (ownership.length > 0) {
    throw new Error(
      'Member merge blocked: secondary member has Coursera progress or identity mappings',
    );
  }
}

/**
 * Agreement revisions are not transferable by the generic merge planner. The
 * executor calls this only after locking both users above. Upload/erasure fence
 * acquisition locks the same user row before inserting a fence, so this separate
 * READ COMMITTED statement observes any operation that won the lock first and
 * prevents a new one until the merge commits. Preview checks are advisory only.
 */
async function enrollmentAgreementMergeConflict(
  tx: TxClient,
  primaryId: string,
  secondaryId: string,
): Promise<MergeConflict | null> {
  const schema = await tx.$queryRaw<Array<{
    submissions: boolean;
    locks: boolean;
    isolation: string;
  }>>(Prisma.sql`
    SELECT
      to_regclass('public.enrollment_agreement_submissions') IS NOT NULL AS submissions,
      to_regclass('public.enrollment_agreement_operation_locks') IS NOT NULL AS locks,
      current_setting('transaction_isolation') AS isolation
  `);
  if (
    schema.length !== 1
    || typeof schema[0].submissions !== 'boolean'
    || typeof schema[0].locks !== 'boolean'
  ) {
    throw new Error('Member merge unavailable: enrollment document safeguards could not be checked. Contact support.');
  }
  if (!schema[0].submissions && !schema[0].locks) return null;
  if (!schema[0].submissions || !schema[0].locks) {
    throw new Error('Member merge unavailable: enrollment document safeguards are not fully installed. Contact support.');
  }

  const ownership = await tx.$queryRaw<Array<{ memberId: string }>>(Prisma.sql`
    SELECT subject_member_id AS "memberId" FROM enrollment_agreement_submissions
    WHERE subject_member_id IN (${Prisma.join([primaryId, secondaryId])})
    UNION
    SELECT member_id AS "memberId" FROM enrollment_agreement_operation_locks
    WHERE member_id IN (${Prisma.join([primaryId, secondaryId])})
  `);
  if (ownership.length > 0) {
    return {
      field: 'enrollmentAgreement',
      primaryValue: ownership.some((row) => row.memberId === primaryId),
      secondaryValue: ownership.some((row) => row.memberId === secondaryId),
      message:
        'Cannot merge: one or both students have enrollment agreement records or a document operation in progress. ' +
        'Contact support to reconcile the operation and map the agreement records before merging. ' +
        'Signed documents will not be transferred automatically.',
    };
  }
  if (!interactiveTransactionsGuaranteed() || schema[0].isolation !== 'read committed') {
    return {
      field: 'enrollmentAgreementTransaction',
      primaryValue: null,
      secondaryValue: null,
      message:
        'Cannot merge safely in this environment: enrollment document protection requires an interactive READ COMMITTED transaction. ' +
        'Contact support; no student records have been changed.',
    };
  }
  return null;
}

// A profile is transferred only when the survivor lacks one. Its legacy
// role can grant access independently of UserRole and staff persona rows.
const PROFILE_ROLE_CONFLICT = 'The duplicate has a non-member profile role. Ask an administrator to review the accounts before merging.';

/**
 * Check for unresolvable conflicts before merging.
 * Returns empty array if safe to proceed.
 */
export async function checkMergeConflicts(
  tx: TxClient,
  primaryId: string,
  secondaryId: string,
): Promise<MergeConflict[]> {
  return conflictsForPair(tx, await loadMergePair(tx, primaryId, secondaryId));
}

async function conflictsForPair(tx: TxClient, pair: MergePair): Promise<MergeConflict[]> {
  const { primary, secondary, profileToMove } = pair;
  const primaryId = primary.id;
  const secondaryId = secondary.id;
  const conflicts: MergeConflict[] = [];

  // Check every revision and operation fence, even when the feature UI is off.
  // Missing both rollout tables is the only backwards-compatible no-op.
  const agreementConflict = await enrollmentAgreementMergeConflict(tx, primaryId, secondaryId);
  if (agreementConflict) conflicts.push(agreementConflict);

  // A draft anchors the original learner's submissions and reviews. Moving
  // just the enrollment strands that history. Legacy signed packets also
  // require a live member, independently of who signed them.
  const [labWork, billingPacket] = await Promise.all([
    tx.memberLabDraft.findFirst({
      where: { organizationId: secondary.organizationId, userId: secondaryId },
      select: { id: true },
    }),
    tx.trainingBillingPacket.findFirst({
      where: { organizationId: secondary.organizationId, memberId: secondaryId },
      select: { id: true },
    }),
  ]);
  if (profileToMove && profileToMove.role !== 'member') {
    conflicts.push({ field: 'profile.role', primaryValue: null, secondaryValue: true, message: PROFILE_ROLE_CONFLICT });
  }
  if (labWork) {
    conflicts.push({
      field: 'memberLabDraft.userId',
      primaryValue: null,
      secondaryValue: true,
      message: 'The duplicate account has saved lab work. Contact support to preserve its drafts, submissions and reviews before merging.',
    });
  }
  if (billingPacket) {
    conflicts.push({
      field: 'trainingBillingPacket.memberId',
      primaryValue: null,
      secondaryValue: true,
      message: 'The duplicate account has a signed billing packet. Contact support to preserve the signed records before merging.',
    });
  }

  // Critical scalar conflicts
  if (primary.enrolledProgram && secondary.enrolledProgram && primary.enrolledProgram !== secondary.enrolledProgram) {
    conflicts.push({
      field: 'enrolledProgram',
      primaryValue: primary.enrolledProgram,
      secondaryValue: secondary.enrolledProgram,
      message: `Both members are enrolled in different programs (${primary.enrolledProgram} vs ${secondary.enrolledProgram})`,
    });
  }

  if (primary.workspaceEmail && secondary.workspaceEmail && primary.workspaceEmail !== secondary.workspaceEmail) {
    conflicts.push({
      field: 'workspaceEmail',
      primaryValue: primary.workspaceEmail,
      secondaryValue: secondary.workspaceEmail,
      message: 'Both members have different workspace emails',
    });
  }

  // Relations where two distinct real-world records collide and only one can
  // survive. The merge is refused rather than letting a rule pick: a placement
  // is the outcome the product exists to produce, and a message thread is a
  // member waiting on a reply. Raised here so the admin sees it in the preview
  // before confirming, not as a failure afterwards.
  for (const spec of MEMBER_MERGE_REPOINT_PLAN) {
    const resolution = resolutionFor(spec);
    if (resolution.strategy !== 'requireDecision') continue;
    const outcome = await previewRepoint(tx, spec, primaryId, secondaryId);
    if (outcome.keptOnSecondary === 0) continue;

    // Name the two records, not just the table. A refusal an admin cannot act
    // on is a dead end; this one tells them exactly what to compare and what
    // to do before they try again.
    const select = Object.fromEntries(resolution.describeBy.map((column) => [column, true as const]));
    const delegate = repointDelegate(tx, spec.model);
    const [primaryRows, secondaryRows] = await Promise.all([
      delegate.findMany({ where: { [spec.field]: primaryId }, select }),
      delegate.findMany({ where: { [spec.field]: secondaryId }, select }),
    ]);
    const label = spec.stranded?.noun ?? `a ${spec.model} row`;
    const primaryDescription = describeRow(resolution.describeBy, primaryRows[0]);
    const secondaryDescription = describeRow(resolution.describeBy, secondaryRows[0]);
    conflicts.push({
      field: `${spec.model}.${spec.field}`,
      primaryValue: primaryDescription,
      secondaryValue: secondaryDescription,
      message:
        `Both members hold ${label} and only one can survive the merge — ` +
        `this member keeps "${primaryDescription}", the duplicate has "${secondaryDescription}". ` +
        `Decide which is real, then delete or correct the one you are not keeping ` +
        `before merging. The merge will go through once only one of them exists.`,
    });
  }

  // These assignments grant portal access independently of staff roles.
  const leadership = [
    ['subgroupLeader.userId', secondary._count.subgroupLeaderRows, 'subgroup'],
    ['subgroup.leaderId', secondary._count.subgroupsLed, 'subgroup'],
    ['chapter.leaderId', secondary._count.chaptersLed, 'chapter'],
  ] as const;
  for (const [field, count, group] of leadership) {
    if (!count) continue;
    conflicts.push({
      field, primaryValue: null, secondaryValue: true,
      message: `The duplicate is a ${group} leader. Keep that account as primary or reassign its leadership before merging.`,
    });
  }

  // Unique-constrained persona conflicts. `uniqueMoves` silently copies a
  // counselor / partner / employer / mentor row onto the survivor when only
  // the duplicate holds it, and `userRole` repoints any roleId the primary
  // lacks. `isCounselor` / `isPartner` / `isAdmin` then grant that portal.
  const [
    primaryCounselor, secondaryCounselor,
    primaryMentor, secondaryMentor,
    primaryPartnerUser, secondaryPartnerUser,
    primaryEmployer, secondaryEmployer,
    primaryRoles, secondaryRoles,
  ] = await Promise.all([
    tx.counselor.findUnique({ where: { userId: primaryId } }),
    tx.counselor.findUnique({ where: { userId: secondaryId } }),
    tx.mentor.findUnique({ where: { userId: primaryId } }),
    tx.mentor.findUnique({ where: { userId: secondaryId } }),
    tx.partnerUser.findUnique({ where: { userId: primaryId } }),
    tx.partnerUser.findUnique({ where: { userId: secondaryId } }),
    tx.employer.findUnique({ where: { userId: primaryId } }),
    tx.employer.findUnique({ where: { userId: secondaryId } }),
    tx.userRole.findMany({
      where: { userId: primaryId },
      select: { roleId: true, role: { select: { name: true } } },
    }),
    tx.userRole.findMany({
      where: { userId: secondaryId },
      select: { roleId: true, role: { select: { name: true } } },
    }),
  ]);

  refuseOneSidedPersona(conflicts, 'counselorProfile', primaryCounselor, secondaryCounselor, 'a counselor profile');
  refuseOneSidedPersona(conflicts, 'mentorProfile', primaryMentor, secondaryMentor, 'a mentor profile');
  refuseOneSidedPersona(conflicts, 'partnerUser', primaryPartnerUser, secondaryPartnerUser, 'a partner user profile');
  refuseOneSidedPersona(conflicts, 'employer', primaryEmployer, secondaryEmployer, 'an employer profile');

  if (primaryCounselor && secondaryCounselor) {
    conflicts.push({ field: 'counselorProfile', primaryValue: true, secondaryValue: true, message: 'Both members have counselor profiles' });
  }
  if (primaryMentor && secondaryMentor) {
    conflicts.push({ field: 'mentorProfile', primaryValue: true, secondaryValue: true, message: 'Both members have mentor profiles' });
  }
  if (primaryPartnerUser && secondaryPartnerUser) {
    conflicts.push({ field: 'partnerUser', primaryValue: true, secondaryValue: true, message: 'Both members have partner user profiles' });
  }
  if (primaryEmployer && secondaryEmployer) {
    conflicts.push({ field: 'employer', primaryValue: true, secondaryValue: true, message: 'Both members have employer profiles' });
  }

  const primaryPrivileged = privilegedRoleNames(primaryRoles);
  const extraPrivileged = [...privilegedRoleNames(secondaryRoles)].filter(
    (name) => !primaryPrivileged.has(name),
  );
  if (extraPrivileged.length > 0) {
    conflicts.push({
      field: 'userRole',
      primaryValue: [...primaryPrivileged],
      secondaryValue: extraPrivileged,
      message:
        'The duplicate holds a role this member does not. Merging would grant that access to the surviving account. ' +
        'Keep the privileged account as primary, or remove the extra role before merging.',
    });
  }

  return conflicts;
}

const PRIVILEGED_ROLE_NAMES = new Set<string>(
  ROLE_PRECEDENCE.filter((name) => name !== 'member'),
);

function privilegedRoleNames(
  rows: Array<{ role?: { name?: string } | null }>,
): Set<string> {
  const names = new Set<string>();
  for (const row of rows) {
    const name = normalizeRoleName(row.role?.name);
    if (PRIVILEGED_ROLE_NAMES.has(name)) names.add(name);
  }
  return names;
}

function refuseOneSidedPersona(
  conflicts: MergeConflict[],
  field: string,
  primaryHas: unknown,
  secondaryHas: unknown,
  noun: string,
) {
  if (secondaryHas && !primaryHas) {
    conflicts.push({
      field,
      primaryValue: false,
      secondaryValue: true,
      message:
        `The duplicate has ${noun} this member does not. ` +
        'Merging would grant that access to the surviving account. ' +
        'Keep the staff account as primary, or remove the extra profile before merging.',
    });
  }
}

/**
 * Build a preview of what will happen during a merge without mutating anything.
 */
export async function buildMergePreview(
  tx: TxClient,
  primaryId: string,
  secondaryId: string,
): Promise<MergePreview> {
  const pair = await loadMergePair(tx, primaryId, secondaryId);
  const { primary, secondary } = pair;
  const conflicts = await conflictsForPair(tx, pair);

  // Count relations that would be repointed (read-only check)
  const relationsToRepoint: MergePreview['relationsToRepoint'] = [];

  // Counted from the same plan the executor runs, so the preview can no
  // longer promise a move the executor does not make (it used to name
  // `invitation.invitedById` while the executor asked for a column that does
  // not exist). Each entry also reports the split: a row whose unique key the
  // primary already holds will stay on the merged-away account, which the
  // admin now sees BEFORE confirming instead of discovering as a failed merge.
  const previewOnlyKeys = new Set(MEMBER_MERGE_PREVIEW_ONLY.map((spec) => `${spec.model}.${spec.field}`));
  for (const spec of [...MEMBER_MERGE_REPOINT_PLAN, ...MEMBER_MERGE_PREVIEW_ONLY]) {
    const outcome = await previewRepoint(tx, spec, primaryId, secondaryId);
    if (outcome.count > 0) {
      const blocked = previewOnlyKeys.has(`${spec.model}.${spec.field}`);
      relationsToRepoint.push({
        model: spec.model,
        field: spec.field,
        ...outcome,
        // These are never repointed: the Coursera guard refuses the merge
        // first. Counting them as "moving" promised something untrue.
        ...(blocked ? { blocked: true, moving: 0, keptOnSecondary: 0 } : {}),
        // Only when something is actually left behind: a label on a relation
        // that moves cleanly would be a warning about nothing.
        ...(!blocked && outcome.keptOnSecondary > 0 && spec.stranded ? { stranded: spec.stranded } : {}),
      });
    }
  }

  // What the merge does to the Points tile, computed the same way the executor
  // will: the ledger the primary ends up with, minus the rows that collide.
  const pointsSpec = MEMBER_MERGE_REPOINT_PLAN.find(
    (spec) => spec.model === 'pointsTransaction' && spec.field === 'userId',
  );
  const [primaryPoints, primaryLedger, secondaryLedger] = await Promise.all([
    tx.memberPoints.findUnique({ where: { userId: primaryId }, select: { totalPoints: true } }),
    tx.pointsTransaction.aggregate({ where: { userId: primaryId }, _sum: { points: true } }),
    tx.pointsTransaction.findMany({
      where: { userId: secondaryId },
      select: { event: true, entityId: true, points: true },
    }),
  ]);
  const primaryKeySet = new Set(
    (
      await tx.pointsTransaction.findMany({
        where: { userId: primaryId },
        select: { event: true, entityId: true },
      })
    ).map((row) => `${row.event}\u0000${row.entityId}`),
  );
  const movingPoints = pointsSpec
    ? secondaryLedger
        .filter((row) => !primaryKeySet.has(`${row.event}\u0000${row.entityId}`))
        .reduce((sum, row) => sum + row.points, 0)
    : 0;
  const primaryTotal = primaryPoints?.totalPoints ?? 0;
  const mergedTotal = (primaryLedger._sum.points ?? 0) + movingPoints;
  const points = {
    primaryTotal,
    mergedTotal,
    primaryLevel: getLevelForPoints(primaryTotal).name,
    mergedLevel: getLevelForPoints(mergedTotal).name,
    changes: primaryTotal !== mergedTotal,
  };

  const scalarFieldsToMerge = Object.keys(scalarMergeData(pair)).filter(
    (field) => !pair.seat.clearStamps || !field.startsWith('courseraEnrollmentApproved'),
  );

  return {
    points,
    primary: {
      id: primary.id,
      fullName: primary.fullName,
      email: primary.email,
      phone: primary.phone,
      enrolledProgram: primary.enrolledProgram,
      assessmentCompleted: primary.assessmentCompleted,
    },
    secondary: {
      id: secondary.id,
      fullName: secondary.fullName,
      email: secondary.email,
      phone: secondary.phone,
      enrolledProgram: secondary.enrolledProgram,
      assessmentCompleted: secondary.assessmentCompleted,
    },
    conflicts,
    relationsToRepoint,
    scalarFieldsToMerge,
    seatApprovalRemoved: primary.courseraEnrollmentApproved && !pair.seat.approved,
  };
}

type ProfileConsentRow = {
  isMinor?: boolean | null;
  parentalConsentGiven?: boolean | null;
  parentalConsentDate?: Date | null;
  parentGuardianName?: string | null;
  parentGuardianEmail?: string | null;
  parentGuardianPhone?: string | null;
};

/**
 * Copy a completed guardian-consent record onto the surviving profile when
 * the primary already has a profile. Does not overwrite consent the
 * primary already holds.
 */
function guardianConsentLift(
  primary: ProfileConsentRow,
  secondary: ProfileConsentRow,
) {
  if (!secondary.parentalConsentGiven || primary.parentalConsentGiven) return null;
  return {
    parentalConsentGiven: true,
    parentalConsentDate: secondary.parentalConsentDate ?? null,
    parentGuardianName: secondary.parentGuardianName ?? primary.parentGuardianName ?? null,
    parentGuardianEmail: secondary.parentGuardianEmail ?? primary.parentGuardianEmail ?? null,
    parentGuardianPhone: secondary.parentGuardianPhone ?? primary.parentGuardianPhone ?? null,
    isMinor: Boolean(primary.isMinor || secondary.isMinor),
  };
}

/**
 * A member may hold one `open` at-risk alert (partial unique index
 * `at_risk_alerts_one_open_per_user_idx`, which the Prisma schema cannot
 * express, so the repoint plan does not know about it). When both accounts have
 * one, keep the primary's, carry over anything the member reported, and resolve
 * the duplicate before the rows move.
 */
async function foldDuplicateOpenAlert(tx: TxClient, primaryId: string, secondaryId: string): Promise<boolean> {
  const select = { id: true, score: true, factors: true };
  const [primaryAlert] = await tx.atRiskAlert.findMany({ where: { userId: primaryId, status: 'open' }, select, take: 1 });
  const [secondaryAlert] = await tx.atRiskAlert.findMany({ where: { userId: secondaryId, status: 'open' }, select, take: 1 });
  if (!primaryAlert || !secondaryAlert) return false;

  const reported = memberReportedFactors(secondaryAlert.factors);
  if (reported.length > 0) {
    const factors = Array.isArray(primaryAlert.factors) ? primaryAlert.factors : [];
    const known = new Set(memberReportedFactors(factors).map((factor) => factor.name));
    await tx.atRiskAlert.update({
      where: { id: primaryAlert.id },
      data: {
        score: Math.max(primaryAlert.score, secondaryAlert.score),
        factors: [...factors, ...reported.filter((factor) => !known.has(factor.name))] as Prisma.InputJsonValue,
      },
    });
  }
  await tx.atRiskAlert.update({
    where: { id: secondaryAlert.id },
    data: { status: 'resolved', resolvedAt: new Date() },
  });
  return true;
}

/**
 * Execute the member merge. Must be run inside a transaction.
 */
export async function executeMemberMerge(
  tx: TxClient,
  primaryId: string,
  secondaryId: string,
  actorUserId: string,
): Promise<MergeResult> {
  // Only pin the expected tenant here. A writer can still commit before we acquire the locks.
  const scope = await tx.user.findUnique({ where: { id: primaryId }, select: { organizationId: true } });
  if (!scope) throw new Error('One or both members not found');

  // Bound questionnaires call consumeTokenizedLink before lockEligibilityMember.
  // persistGuardianConsent also claims the link first, then may need a user lock to insert a profile.
  await tx.$queryRaw(Prisma.sql`
    SELECT id FROM tokenized_link WHERE subject_user_id IN (${Prisma.join([primaryId, secondaryId])})
    ORDER BY id FOR UPDATE
  `);
  await assertNoCourseraOwnershipForMemberMerge(tx, primaryId, secondaryId, scope.organizationId);
  // Consent can change on the profile without updating the user row.
  await tx.$queryRaw(Prisma.sql`
    SELECT id FROM profiles WHERE user_id IN (${Prisma.join([primaryId, secondaryId])})
    ORDER BY user_id FOR UPDATE
  `);
  // Keep assignment and collision keys stable between the seat decision and the repoint.
  await tx.$queryRaw(Prisma.sql`
    SELECT id FROM course_enrollments WHERE user_id IN (${Prisma.join([primaryId, secondaryId])})
    ORDER BY id FOR UPDATE
  `);
  const pair = await loadMergePair(tx, primaryId, secondaryId);
  const { primary, secondary, profileToMove, profileUpdate } = pair;
  if (primary.deletedAt || secondary.deletedAt) throw new Error('Cannot merge deleted members');
  if (primary.organizationId !== scope.organizationId || secondary.organizationId !== scope.organizationId) {
    throw new Error('Cannot merge members from different organizations');
  }
  const conflicts = await conflictsForPair(tx, pair);
  if (conflicts.length > 0) {
    throw new Error(
      `Merge blocked by ${conflicts.length} conflict(s): ${conflicts.map((c) => c.message).join('; ')}`,
    );
  }

  const repointed: string[] = [];
  const mergedFields: string[] = [];

  // Declare this merge pair for the transaction so the billing-case identity
  // trigger (migration 20260927230000_billing_two_stage_j5_j6) lets
  // billing_cases.member_id follow the survivor; any other repoint is refused.
  await tx.$queryRaw(Prisma.sql`SELECT set_config('app.billing_member_merge', ${`${secondaryId}>${primaryId}`}, true)`);

  if (await foldDuplicateOpenAlert(tx, primaryId, secondaryId)) repointed.push('atRiskAlert(open case combined)');

  // 1. Repoint relations, leaf tables first, from the single plan the merge
  // preview also reads. A relation whose unique key the primary already holds
  // is left on the merged-away account rather than allowed to abort the
  // transaction; nothing is deleted, because the secondary is soft-deleted and
  // the row stays recoverable. Failures are no longer swallowed: a duplicate
  // key has already poisoned the transaction, and a validation error means the
  // plan disagrees with the schema, so both must stop the merge.
  for (const spec of MEMBER_MERGE_REPOINT_PLAN) {
    let outcome: RepointOutcome;
    try {
      outcome = await repointRelation(tx, spec, primaryId, secondaryId);
    } catch (error) {
      throw new Error(describeRepointFailure(spec, error), { cause: error });
    }
    const notes: string[] = [];
    if (outcome.keptOnSecondary > 0) notes.push(`${outcome.keptOnSecondary} kept on the merged account`);
    if (outcome.lifted > 0) notes.push(`${outcome.lifted} lifted onto the primary`);
    if (outcome.moved > 0 || notes.length > 0) {
      repointed.push(
        `${spec.model}.${spec.field}(${outcome.moved}${notes.length ? `, ${notes.join(', ')}` : ''})`,
      );
    }
  }

  // 2. CourseProgress — merge intelligently
  const secondaryCourseProgress = await tx.courseProgress.findMany({
    where: { userId: secondaryId },
    take: 500,
  });
  let mergedCourseProgress = 0;
  for (const row of secondaryCourseProgress) {
    const existing = await tx.courseProgress.findUnique({
      where: {
        userId_programSlug_courseSlug: {
          userId: primaryId,
          programSlug: row.programSlug,
          courseSlug: row.courseSlug,
        },
      },
    });
    if (!existing) {
      await tx.courseProgress.update({ where: { id: row.id }, data: { userId: primaryId } });
      mergedCourseProgress += 1;
      continue;
    }

    const rowWins =
      STATUS_RANK[row.status] > STATUS_RANK[existing.status] ||
      row.percentComplete > existing.percentComplete ||
      (row.completedAt != null && (existing.completedAt == null || row.completedAt > existing.completedAt));
    if (rowWins) {
      await tx.courseProgress.update({
        where: { id: existing.id },
        data: {
          status: row.status,
          percentComplete: Math.max(existing.percentComplete, row.percentComplete),
          scoreScaled: existing.scoreScaled ?? row.scoreScaled,
          scoreRaw: existing.scoreRaw ?? row.scoreRaw,
          startedAt: existing.startedAt ?? row.startedAt,
          completedAt: existing.completedAt && row.completedAt
            ? (existing.completedAt > row.completedAt ? existing.completedAt : row.completedAt)
            : existing.completedAt ?? row.completedAt,
        },
      });
    }
    await tx.courseProgress.delete({ where: { id: row.id } });
    mergedCourseProgress += 1;
  }
  if (mergedCourseProgress > 0) repointed.push(`courseProgress(${mergedCourseProgress})`);

  // 3. MemberProgramProgress — merge or repoint
  const secondaryRollups = await tx.memberProgramProgress.findMany({ take: 500, where: { userId: secondaryId } });
  let mergedRollups = 0;
  for (const row of secondaryRollups) {
    const existing = await tx.memberProgramProgress.findUnique({
      where: { userId_programSlug: { userId: primaryId, programSlug: row.programSlug } },
    });
    if (existing) {
      await tx.memberProgramProgress.update({
        where: { id: existing.id },
        data: {
          coursesCompleted: Math.max(existing.coursesCompleted, row.coursesCompleted),
          averagePercent: Math.max(existing.averagePercent, row.averagePercent),
        },
      });
      await tx.memberProgramProgress.delete({ where: { id: row.id } });
    } else {
      await tx.memberProgramProgress.update({ where: { id: row.id }, data: { userId: primaryId } });
    }
    mergedRollups += 1;
  }
  if (mergedRollups > 0) repointed.push(`memberProgramProgress(${mergedRollups})`);

  // 4. Unique-constrained relations — move only if primary lacks one
  if (profileToMove) {
    // A concurrent role change must roll the whole merge back, not move
    // a different role than the one just checked.
    const moved = await tx.profile.updateMany({
      where: { id: profileToMove.id, userId: secondaryId, role: 'member' },
      data: { userId: primaryId },
    });
    if (moved.count !== 1) throw new Error('The profile changed during the merge. Review both accounts again.');
    repointed.push('profile(1)');
  } else if (profileUpdate) {
    await tx.profile.update({ where: { userId: primaryId }, data: profileUpdate });
    repointed.push('parentalConsentGiven' in profileUpdate ? 'profile.guardianConsent(lifted)' : 'profile.isMinor');
  }
  const uniqueMoves: Array<{ model: string; field: string; name: string }> = [
    { model: 'memberPoints', field: 'userId', name: 'memberPoints' },
    { model: 'counselor', field: 'userId', name: 'counselor' },
    { model: 'mentor', field: 'userId', name: 'mentor' },
    { model: 'partnerUser', field: 'userId', name: 'partnerUser' },
    { model: 'employer', field: 'userId', name: 'employer' },
  ];

  for (const { model, field, name } of uniqueMoves) {
    const primaryRow = await ((tx as any)[model] as { findUnique: (args: any) => Promise<any> }).findUnique({
      where: { [field]: primaryId },
    });
    const secondaryRow = await ((tx as any)[model] as { findUnique: (args: any) => Promise<any> }).findUnique({
      where: { [field]: secondaryId },
    });
    if (!primaryRow && secondaryRow) {
      await ((tx as any)[model] as { update: (args: any) => Promise<any> }).update({
        where: { [field]: secondaryId },
        data: { [field]: primaryId },
      });
      repointed.push(`${name}(1)`);
    }
  }

  // 4b. Recompute the points counter from the ledger.
  //
  // `member_points.total_points` is maintained by `awardPoints` as a running
  // `increment`, never recomputed, and step 4 only moves the row when the
  // primary has none. So a merge used to hand the primary every one of the
  // secondary's `points_transactions` rows while leaving the counter alone —
  // a permanent, silent undercount on the number `/dashboard` prints, with
  // the trend line beneath it drawn from the ledger that did move.
  //
  // Recomputing rather than adding is also the only version that is correct
  // if a merge is retried, and it repairs any drift the member already had.
  const ledger = await tx.pointsTransaction.aggregate({
    where: { userId: primaryId },
    _sum: { points: true },
  });
  const ledgerTotal = ledger._sum.points ?? 0;
  const existingPoints = await tx.memberPoints.findUnique({
    where: { userId: primaryId },
    select: { totalPoints: true },
  });
  // Only write when it actually changes. Without this every merge created a
  // memberPoints row for two members who have never earned anything and logged
  // a 0 -> 0 "change".
  if (existingPoints ? existingPoints.totalPoints !== ledgerTotal : ledgerTotal !== 0) {
    await tx.memberPoints.upsert({
      where: { userId: primaryId },
      create: { userId: primaryId, totalPoints: ledgerTotal, level: getLevelForPoints(ledgerTotal).name },
      update: { totalPoints: ledgerTotal, level: getLevelForPoints(ledgerTotal).name },
    });
    mergedFields.push(
      `memberPoints.totalPoints (${existingPoints?.totalPoints ?? 0} -> ${ledgerTotal}, recomputed from the ledger)`,
    );
  }

  // 5. Use the same reconciliation as preview, based on the locked rows.
  const updateData = scalarMergeData(pair);
  mergedFields.push(...Object.keys(updateData));

  if (Object.keys(updateData).length > 0) {
    await tx.user.update({ where: { id: primaryId }, data: updateData });
  }

  // 6. Soft-delete secondary
  await tx.user.update({
    where: { id: secondaryId },
    data: { deletedAt: new Date(), email: `${secondary.email}.merged-${secondaryId}` },
  });

  // 7. Log merge
  await tx.workflowDiagnostic.create({
    data: {
      workflow: 'member_merge',
      status: 'ok',
      actorUserId,
      method: 'manual_merge',
      summary: `Merged member ${secondaryId} into ${primaryId}`,
      metadata: {
        primaryId,
        secondaryId,
        repointed,
        mergedFields,
        secondaryEmail: secondary.email,
        primaryEmail: primary.email,
      },
    },
  });

  return { primaryId, secondaryId, repointed, mergedFields };
}
