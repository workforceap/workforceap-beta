/**
 * Member merge, against a real PostgreSQL.
 *
 * Every case here failed on `origin/master` before the fix, and three of them
 * failed in a way no mock could show, because the fault was PostgreSQL's
 * transaction semantics rather than the code's control flow: a duplicate key
 * aborts the whole transaction, so swallowing the error in JS and carrying on
 * produced a `25P02` on an unrelated statement several tables later.
 *
 * Runs only in the database-contract lane (`npm run test:db-contract`, or
 * `TEST_REAL_DB=1`); `scripts/test-unit.mjs` skips it otherwise.
 *
 * Uses the shared client from lib/db/prisma like the other two real-DB
 * suites. A bare `new PrismaClient()` ran the merge transactions below with
 * Prisma's defaults (maxWait 2 s, timeout 5 s); executeMemberMerge issues
 * roughly 180 statements per interactive transaction, so on a loaded CI
 * runner sharing one PostgreSQL with the other suites the 5 s budget is the
 * likely cause of the intermittent `Database contract (PostgreSQL 16)`
 * failure. The shared client sets maxWait 5 s / timeout 10 s
 * (lib/db/prisma.ts), the same values production runs with.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { LEGACY_CURRICULUM_VERSION } from '../content/programCurriculumManifest';
import { prisma } from '../db/prisma';
import { escalateToCounselor } from '../member/counselorEscalation';
import { upsertEquivalentCourseEnrollment } from '../member/courseEnrollmentAssignment';

import type { Prisma } from '@prisma/client';
import { courseraApprovalBlockedByConsent } from '@/lib/admin/courseraConsentGate';
import { saveEligibilityScreening } from '@/lib/apply/saveEligibilityScreening';
import { persistGuardianConsent } from '@/lib/consent/guardianConsentPersistence';
import { isMemberWioaVerified } from '@/lib/platform/trainingEnrollmentGate';
import { consumeTokenizedLink } from '@/lib/tokenizedLink';
import { lockEligibilityMember } from '@/lib/wioa/eligibilityForm';
import { loadLastWioaStaffDecision, recordWioaReviewSnapshot } from '@/lib/wioa/reviewSnapshot';

import { buildMergePreview, executeMemberMerge } from './memberMerge';

type Fixture = {
  organizationId: string;
  primaryId: string;
  secondaryId: string;
};

async function organizationId(): Promise<string> {
  // Always create our own organization. `node --test` runs the contract
  // suites' files in parallel against one shared contract database, and
  // `findFirst` here adopted whichever organization another suite had just
  // created (roles.test.ts, memberOnlyWhere.realdb.test.ts), seeding the
  // merge fixtures into it; that suite's teardown then failed on
  // users_organization_id_fkey. The lane was a ~50/50 race on master
  // because of it (three clean runs: fail / pass / fail).
  const created = await prisma.organization.create({
    data: { name: `merge-proof-${randomUUID()}`, slug: `merge-proof-${randomUUID()}` },
    select: { id: true },
  });
  return created.id;
}

async function makeFixture(): Promise<Fixture> {
  const orgId = await organizationId();
  const primaryId = randomUUID();
  const secondaryId = randomUUID();
  await prisma.user.createMany({
    data: [
      { id: primaryId, email: `merge-primary-${primaryId}@example.invalid`, fullName: 'Merge Primary', organizationId: orgId },
      { id: secondaryId, email: `merge-secondary-${secondaryId}@example.invalid`, fullName: 'Merge Secondary', organizationId: orgId },
    ],
  });
  return { organizationId: orgId, primaryId, secondaryId };
}

async function cleanup(fixture: Fixture) {
  const ids = [fixture.primaryId, fixture.secondaryId];
  await prisma.memberSubgroup.deleteMany({ where: { memberId: { in: ids } } });
  await prisma.invitation.deleteMany({ where: { invitedById: { in: ids } } });
  await prisma.subgroup.deleteMany({ where: { createdBy: { in: ids } } });
  await prisma.trainingAccessRequest.deleteMany({ where: { userId: { in: ids } } });
  await prisma.learningProgress.deleteMany({ where: { userId: { in: ids } } });
  await prisma.readinessChecklist.deleteMany({ where: { userId: { in: ids } } });
  await prisma.placedOutcome.deleteMany({ where: { userId: { in: ids } } });
  await prisma.pointsTransaction.deleteMany({ where: { userId: { in: ids } } });
  await prisma.memberPoints.deleteMany({ where: { userId: { in: ids } } });
  await prisma.workflowDiagnostic.deleteMany({ where: { actorUserId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
}

function merge(fixture: Fixture) {
  return prisma.$transaction((tx) =>
    executeMemberMerge(tx, fixture.primaryId, fixture.secondaryId, fixture.primaryId),
  );
}

// The contract database is built with `db push`, which cannot create a partial index.
const ensureOpenAlertIndex = () => prisma.$executeRawUnsafe(
  `CREATE UNIQUE INDEX IF NOT EXISTS "at_risk_alerts_one_open_per_user_idx" ON "at_risk_alerts" ("user_id") WHERE status = 'open'`,
);
const TROUBLE = { name: 'first90_trouble_reported', weight: 1, description: 'Reported trouble' };

test('two open at-risk alerts fold into one instead of aborting the merge', async (t) => {
  await ensureOpenAlertIndex();
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));
  await prisma.atRiskAlert.createMany({
    data: [
      { userId: fixture.primaryId, status: 'open', score: 50, factors: [{ name: 'no_login_7_days', weight: 25 }] },
      { userId: fixture.secondaryId, status: 'open', score: 75, factors: [TROUBLE] },
      { userId: fixture.secondaryId, status: 'acknowledged', score: 60, factors: [] },
    ],
  });

  await merge(fixture);

  const rows = await prisma.atRiskAlert.findMany({ where: { userId: fixture.primaryId } });
  assert.equal(rows.length, 3, 'no alert history is lost');
  const open = rows.filter((row) => row.status === 'open');
  assert.equal(open.length, 1);
  assert.equal(open[0].score, 75);
  assert.deepEqual((open[0].factors as Array<{ name: string }>).map((factor) => factor.name), ['no_login_7_days', TROUBLE.name]);
});

test('concurrent member reports share one open alert and lose neither report', async (t) => {
  await ensureOpenAlertIndex();
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));
  const report = (factorName: string) => escalateToCounselor({
    userId: fixture.primaryId, factorName, summary: factorName, noteContent: factorName,
  });
  await Promise.all([report('first90_trouble_reported'), report('placement_survey_job_loss_reported')]);

  const open = await prisma.atRiskAlert.findMany({ where: { userId: fixture.primaryId, status: 'open' } });
  assert.equal(open.length, 1);
  assert.equal(await prisma.counselorNote.count({ where: { memberId: fixture.primaryId } }), 2);
});

test('a shared one-off award no longer aborts the merge', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));

  // Both members completed the assessment. `awardPoints` leaves entityId at
  // its default '', so the two rows share (event, entity_id) and the repoint
  // used to raise P2002 — which aborted the transaction and killed the merge
  // with an error naming course_progress.
  await prisma.pointsTransaction.createMany({
    data: [
      { userId: fixture.primaryId, event: 'assessment_completed', entityId: '', points: 100 },
      { userId: fixture.secondaryId, event: 'assessment_completed', entityId: '', points: 100 },
      { userId: fixture.secondaryId, event: 'course_completed', entityId: 'intro', points: 75 },
    ],
  });
  await prisma.memberPoints.createMany({
    data: [
      { userId: fixture.primaryId, totalPoints: 100, level: 'starter' },
      { userId: fixture.secondaryId, totalPoints: 175, level: 'starter' },
    ],
  });

  const result = await merge(fixture);

  // The merged member ends up with ONE assessment award, not two and not an error.
  const primaryRows = await prisma.pointsTransaction.findMany({
    where: { userId: fixture.primaryId },
    select: { event: true, entityId: true, points: true },
    orderBy: { event: 'asc' },
  });
  assert.ok(primaryRows.length > 0, 'the primary must hold rows after the merge');
  assert.equal(primaryRows.filter((row) => row.event === 'assessment_completed').length, 1);
  assert.equal(primaryRows.filter((row) => row.event === 'course_completed').length, 1);

  // The duplicate stays on the merged-away account. Nothing is deleted.
  const strandedCount = await prisma.pointsTransaction.count({ where: { userId: fixture.secondaryId } });
  assert.equal(strandedCount, 1);

  const report = result.repointed.find((entry) => entry.startsWith('pointsTransaction.userId'));
  assert.ok(report, 'the merge report must name the points repoint');
  assert.match(report, /1 kept on the merged account/);
});

test('the points counter is recomputed from the ledger, not left behind', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));

  // No colliding key: every one of the secondary's rows moves.
  await prisma.pointsTransaction.createMany({
    data: [
      { userId: fixture.primaryId, event: 'resume_uploaded', entityId: 'first-upload', points: 50 },
      { userId: fixture.secondaryId, event: 'course_completed', entityId: 'intro', points: 75 },
      { userId: fixture.secondaryId, event: 'job_application', entityId: 'app-1', points: 25 },
    ],
  });
  await prisma.memberPoints.createMany({
    data: [
      { userId: fixture.primaryId, totalPoints: 50, level: 'starter' },
      { userId: fixture.secondaryId, totalPoints: 100, level: 'starter' },
    ],
  });

  await merge(fixture);

  const ledger = await prisma.pointsTransaction.aggregate({
    where: { userId: fixture.primaryId },
    _sum: { points: true },
  });
  const counter = await prisma.memberPoints.findUnique({
    where: { userId: fixture.primaryId },
    select: { totalPoints: true, level: true },
  });
  assert.equal(ledger._sum.points, 150);
  assert.ok(counter, 'the primary must still have a points row');
  // Before the fix this stayed at 50 while the ledger said 150 — the tile and
  // the trend line beneath it disagreeing, permanently.
  assert.equal(counter.totalPoints, 150);
  assert.equal(counter.level, 'starter');
});

test('the recomputed counter counts only the rows that actually moved', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));

  await prisma.pointsTransaction.createMany({
    data: [
      { userId: fixture.primaryId, event: 'assessment_completed', entityId: '', points: 100 },
      { userId: fixture.secondaryId, event: 'assessment_completed', entityId: '', points: 100 },
      { userId: fixture.secondaryId, event: 'certification_earned', entityId: 'comptia', points: 200 },
    ],
  });
  await prisma.memberPoints.create({
    data: { userId: fixture.primaryId, totalPoints: 100, level: 'starter' },
  });

  await merge(fixture);

  const counter = await prisma.memberPoints.findUnique({
    where: { userId: fixture.primaryId },
    select: { totalPoints: true, level: true },
  });
  // 100 kept + 200 moved. The stranded duplicate is NOT counted twice.
  assert.equal(counter?.totalPoints, 300);
  assert.equal(counter?.level, 'builder');
});

test('invitations and subgroup memberships actually move', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));

  const subgroupId = randomUUID();
  await prisma.subgroup.create({
    data: {
      id: subgroupId,
      name: `merge-proof-${subgroupId}`,
      type: 'manager',
      leaderId: fixture.primaryId,
      createdBy: fixture.primaryId,
    },
  });
  await prisma.memberSubgroup.create({
    data: { memberId: fixture.secondaryId, subgroupId, assignmentType: 'manual_admin' },
  });
  await prisma.invitation.create({
    data: {
      email: 'invitee@example.invalid',
      role: 'member',
      invitedById: fixture.secondaryId,
      token: `merge-proof-${randomUUID()}`,
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  });

  await merge(fixture);

  // Before the fix the executor asked for `invitation.inviterId` and
  // `memberSubgroup.userId`, neither of which is a column, so both of these
  // stayed on the dead account and the failure was reported as a
  // "constraint conflict".
  assert.equal(await prisma.invitation.count({ where: { invitedById: fixture.primaryId } }), 1);
  assert.equal(await prisma.invitation.count({ where: { invitedById: fixture.secondaryId } }), 0);
  assert.equal(await prisma.memberSubgroup.count({ where: { memberId: fixture.primaryId } }), 1);
  assert.equal(await prisma.memberSubgroup.count({ where: { memberId: fixture.secondaryId } }), 0);
});

test('the preview reports the collision instead of promising a clean merge', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));

  await prisma.pointsTransaction.createMany({
    data: [
      { userId: fixture.primaryId, event: 'assessment_completed', entityId: '', points: 100 },
      { userId: fixture.secondaryId, event: 'assessment_completed', entityId: '', points: 100 },
      { userId: fixture.secondaryId, event: 'course_completed', entityId: 'intro', points: 75 },
    ],
  });

  const preview = await prisma.$transaction((tx) =>
    buildMergePreview(tx, fixture.primaryId, fixture.secondaryId),
  );

  const points = preview.relationsToRepoint.find((row) => row.model === 'pointsTransaction' && row.field === 'userId');
  assert.ok(points, 'the preview must mention the points rows');
  assert.equal(points.count, 2);
  assert.equal(points.moving, 1);
  assert.equal(points.keptOnSecondary, 1);
  // And it must not invent a conflict: this merge is allowed to proceed.
  assert.equal(preview.conflicts.length, 0);
});

test('state the member was granted is lifted onto the primary, never revoked', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));

  // The reviewer's scenario: the duplicate account is the one that actually
  // got somewhere. Before the resolution rules, every one of these was
  // silently discarded because the primary happened to hold a weaker row.
  await prisma.trainingAccessRequest.createMany({
    data: [
      { userId: fixture.primaryId, providerKey: 'coursera', status: 'PENDING' },
      {
        userId: fixture.secondaryId,
        providerKey: 'coursera',
        status: 'ACTIVE',
        approvedAt: new Date('2026-03-01T00:00:00Z'),
        activatedAt: new Date('2026-03-02T00:00:00Z'),
      },
    ],
  });
  await prisma.learningProgress.createMany({
    data: [
      { userId: fixture.primaryId, pathwayId: 'path-1', completed: false, progress: 0 },
      { userId: fixture.secondaryId, pathwayId: 'path-1', completed: false, progress: 90 },
    ],
  });
  await prisma.readinessChecklist.createMany({
    data: [
      { userId: fixture.primaryId, section: 1, itemKey: 'resume', completed: false },
      { userId: fixture.secondaryId, section: 1, itemKey: 'resume', completed: true, completedAt: new Date() },
    ],
  });

  await merge(fixture);

  const training = await prisma.trainingAccessRequest.findFirst({
    where: { userId: fixture.primaryId, providerKey: 'coursera' },
    select: { status: true, approvedAt: true, activatedAt: true },
  });
  assert.equal(training?.status, 'ACTIVE', 'an ACTIVE grant must not be revoked by a PENDING one');
  assert.ok(training?.approvedAt, 'the approval timestamp comes with it');
  assert.ok(training?.activatedAt);

  const learning = await prisma.learningProgress.findFirst({
    where: { userId: fixture.primaryId, pathwayId: 'path-1' },
    select: { progress: true },
  });
  assert.equal(learning?.progress, 90, '90% progress must not be replaced by 0%');

  const readiness = await prisma.readinessChecklist.findFirst({
    where: { userId: fixture.primaryId, itemKey: 'resume' },
    select: { completed: true },
  });
  assert.equal(readiness?.completed, true, 'a completed item must not become incomplete');

  // Nothing was deleted: the duplicate rows remain on the archived account.
  assert.equal(await prisma.learningProgress.count({ where: { userId: fixture.secondaryId } }), 1);
});

test('a weaker duplicate never drags the primary backwards', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));

  await prisma.learningProgress.createMany({
    data: [
      { userId: fixture.primaryId, pathwayId: 'path-1', completed: true, progress: 100 },
      { userId: fixture.secondaryId, pathwayId: 'path-1', completed: false, progress: 10 },
    ],
  });

  await merge(fixture);

  const learning = await prisma.learningProgress.findFirst({
    where: { userId: fixture.primaryId, pathwayId: 'path-1' },
    select: { progress: true, completed: true },
  });
  assert.equal(learning?.progress, 100);
  assert.equal(learning?.completed, true);
});

test('a merge that would strand a placement is refused, not guessed', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));

  // A 2024 internship on the primary and a 2026 engineering role on the
  // duplicate. No rule can honestly pick; a human has to.
  await prisma.placedOutcome.createMany({
    data: [
      {
        userId: fixture.primaryId,
        employerName: 'Old Co',
        jobTitle: 'Intern',
        startingSalary: 20000,
        placedAt: new Date('2024-06-01T00:00:00Z'),
      },
      {
        userId: fixture.secondaryId,
        employerName: 'New Co',
        jobTitle: 'Engineer',
        startingSalary: 95000,
        placedAt: new Date('2026-06-01T00:00:00Z'),
      },
    ],
  });

  await assert.rejects(merge(fixture), /Merge blocked by/);

  // And the admin is told which record needs the decision, before confirming.
  const preview = await prisma.$transaction((tx) =>
    buildMergePreview(tx, fixture.primaryId, fixture.secondaryId),
  );
  const conflict = preview.conflicts.find((entry) => entry.field.startsWith('placedOutcome'));
  assert.ok(conflict, 'the preview must raise the placement as a conflict');
  assert.match(conflict.message, /only one can survive/);
  // It must name the two competing records and say what to do, or the admin
  // is left at a dead end with no way to complete the merge.
  assert.match(conflict.message, /Old Co, Intern/, 'names the record being kept');
  assert.match(conflict.message, /New Co, Engineer/, 'names the record on the duplicate');
  assert.match(conflict.message, /delete or correct the one you are not keeping/);
  assert.match(conflict.message, /merge will go through once only one of them exists/);
  assert.match(conflict.primaryValue as string, /Old Co/);
  assert.match(conflict.secondaryValue as string, /New Co/);

  // Nothing moved, including the points that would have credited a placement
  // whose record is on the other account.
  assert.equal(await prisma.placedOutcome.count({ where: { userId: fixture.secondaryId } }), 1);
});

test('a merge cannot pass a staff role through the duplicate profile', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));
  const { primaryId, secondaryId } = fixture;
  const preview = () => prisma.$transaction((tx) => buildMergePreview(tx, primaryId, secondaryId));
  const profile = await prisma.profile.create({ data: { userId: secondaryId } });
  assert.deepEqual((await preview()).conflicts, []);

  const original = await prisma.profile.update({ where: { id: profile.id }, data: { role: 'super_admin' } });
  assert.ok((await preview()).conflicts.some(({ field }) => field === 'profile.role'));
  await assert.rejects(merge(fixture), /profile role/i);
  assert.deepEqual(await prisma.profile.findUnique({ where: { id: profile.id } }), original);
  assert.equal(await prisma.profile.findUnique({ where: { userId: primaryId } }), null);
  assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: secondaryId } })).deletedAt, null);
});

test('a regular learner profile still follows the surviving account', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));
  const { primaryId, secondaryId } = fixture;
  const profile = await prisma.profile.create({ data: { userId: secondaryId } });
  await merge(fixture);
  const moved = await prisma.profile.findUniqueOrThrow({ where: { id: profile.id } });
  assert.equal(moved.userId, primaryId);
  assert.equal(moved.role, 'member');
});

test('a merge preserves access to lab work and signed packets added after preview', async (t) => {
  const fixture = await makeFixture();
  const { primaryId, secondaryId, organizationId } = fixture;
  const packetNumber = randomUUID();
  t.after(async () => {
    // The packet restricts deletion of its original signer.
    await prisma.trainingBillingPacket.deleteMany({ where: { organizationId, packetNumber } });
    await cleanup(fixture);
  });
  const preview = () => prisma.$transaction((tx) => buildMergePreview(tx, primaryId, secondaryId));
  const owner = { organizationId, userId: secondaryId, programSlug: 'it-support-google' };
  const enrollment = await upsertEquivalentCourseEnrollment(prisma, {
    userId: secondaryId,
    programSlug: owner.programSlug,
    create: { organizationId, curriculumVersion: LEGACY_CURRICULUM_VERSION },
    update: {},
  });
  assert.deepEqual((await preview()).conflicts, []);

  const draft = await prisma.memberLabDraft.create({
    data: {
      ...owner, enrollmentId: enrollment.id, curriculumVersion: enrollment.curriculumVersion,
      labId: 'lab-1', contentVersion: '1', revision: 1, answers: { step: 'saved' },
    },
  });
  const packet = await prisma.trainingBillingPacket.create({
    data: {
      organizationId, memberId: secondaryId, programSlug: owner.programSlug,
      packetNumber, invoiceDate: new Date(), billToName: 'Test board',
      lineItems: [], totalAmount: 100, coverLetterBody: 'Test packet',
      signerName: 'Original signer', signerTitle: 'Director', signedAt: new Date(), signedById: primaryId,
    },
  });

  await assert.rejects(merge(fixture), /Merge blocked by/);
  const fields = (await preview()).conflicts.map(({ field }) => field);
  assert.ok(fields.includes('memberLabDraft.userId'));
  assert.ok(fields.includes('trainingBillingPacket.memberId'));
  const member = await prisma.user.findUniqueOrThrow({ where: { id: secondaryId } });
  assert.equal(member.deletedAt, null);
  assert.equal((await prisma.courseEnrollment.findUniqueOrThrow({ where: { id: enrollment.id } })).userId, secondaryId);
  assert.deepEqual(await prisma.memberLabDraft.findUnique({ where: { id: draft.id } }), draft);
  assert.deepEqual(await prisma.trainingBillingPacket.findUnique({ where: { id: packet.id } }), packet);
});

test('the preview discloses what the merge does to the points total and level', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));

  await prisma.pointsTransaction.createMany({
    data: [
      { userId: fixture.primaryId, event: 'assessment_completed', entityId: '', points: 100 },
      { userId: fixture.secondaryId, event: 'assessment_completed', entityId: '', points: 100 },
      { userId: fixture.secondaryId, event: 'placement_recorded', entityId: 'p-1', points: 500 },
    ],
  });
  await prisma.memberPoints.create({
    data: { userId: fixture.primaryId, totalPoints: 100, level: 'starter' },
  });

  const preview = await prisma.$transaction((tx) =>
    buildMergePreview(tx, fixture.primaryId, fixture.secondaryId),
  );

  assert.equal(preview.points.primaryTotal, 100);
  // 100 kept + 500 moved; the colliding assessment award is not double counted.
  assert.equal(preview.points.mergedTotal, 600);
  assert.equal(preview.points.changes, true);
  assert.notEqual(preview.points.primaryLevel, preview.points.mergedLevel);

  await merge(fixture);
  const after = await prisma.memberPoints.findUnique({
    where: { userId: fixture.primaryId },
    select: { totalPoints: true, level: true },
  });
  // What the preview promised is what the merge did.
  assert.equal(after?.totalPoints, preview.points.mergedTotal);
  assert.equal(after?.level, preview.points.mergedLevel);
});

test('two members with no points at all get no memberPoints row invented', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));

  const result = await merge(fixture);

  assert.equal(await prisma.memberPoints.count({ where: { userId: fixture.primaryId } }), 0);
  assert.equal(
    result.mergedFields.some((field) => field.startsWith('memberPoints.totalPoints')),
    false,
    'a 0 -> 0 change is not a change',
  );
});

function previewMerge({ primaryId, secondaryId }: Fixture) {
  return prisma.$transaction((tx) => buildMergePreview(tx, primaryId, secondaryId));
}

test('a minor without consent does not inherit approval or its audit fields', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));
  const { primaryId, secondaryId } = fixture;
  await prisma.profile.create({ data: { userId: primaryId, isMinor: true, parentalConsentGiven: false } });
  await prisma.user.update({
    where: { id: secondaryId },
    data: {
      courseraEnrollmentApproved: true, courseraEnrollmentApprovedAt: new Date(),
      courseraEnrollmentApprovedById: primaryId,
    },
  });
  const preview = await previewMerge(fixture);
  const result = await merge(fixture);
  const survivor = await prisma.user.findUniqueOrThrow({ where: { id: primaryId } });
  assert.equal(survivor.courseraEnrollmentApproved, false);
  assert.equal(survivor.courseraEnrollmentApprovedAt, null);
  assert.equal(survivor.courseraEnrollmentApprovedById, null);
  for (const fields of [preview.scalarFieldsToMerge, result.mergedFields]) {
    assert.ok(!fields.some((field) => field.startsWith('courseraEnrollmentApproved')));
  }
});

async function waitForMergeLock(tx: Prisma.TransactionClient, pattern: string) {
  // Refresh pg_stat_activity inside this transaction. Only release after seeing our own waiter.
  const deadline = Date.now() + 5000;
  for (;;) {
    await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`;
    const [state] = await tx.$queryRaw<Array<{ waiting: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
          AND query ILIKE ${pattern}
      ) AS waiting`;
    if (state.waiting) return;
    assert.ok(Date.now() < deadline, `merge did not block on ${pattern}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('a refusal committed while merge waits wins, together with the locked contact and consent data', async (t) => {
  const fixture = await makeFixture();
  t.after(() => cleanup(fixture));
  const { primaryId, secondaryId } = fixture;
  const decision = {
    wioaReviewStatus: 'not_eligible', wioaReviewedAt: new Date('2026-12-20T00:00:00Z'),
    wioaReviewedByUserId: primaryId, wioaReviewNotes: 'Staff refused',
  };
  const changedEmail = `changed-${secondaryId}@example.invalid`;
  await prisma.user.update({ where: { id: secondaryId }, data: {
    wioaReviewStatus: 'verified', wioaReviewedAt: new Date('2026-12-01T00:00:00Z'),
    phone: '555-0100', courseraEnrollmentApproved: true,
  } });
  await prisma.profile.create({ data: { userId: primaryId, isMinor: true, parentalConsentGiven: true } });

  let pending: ReturnType<typeof merge> | undefined;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id IN (${primaryId}, ${secondaryId}) ORDER BY id FOR UPDATE`;
      pending = merge(fixture);
      await waitForMergeLock(tx, '%merge_user%FOR UPDATE%');
      await tx.user.update({ where: { id: primaryId }, data: { ...decision, phone: '555-0199' } });
      await tx.user.update({ where: { id: secondaryId }, data: { email: changedEmail } });
      await tx.profile.update({ where: { userId: primaryId }, data: { parentalConsentGiven: false } });
    });
  } finally {
    await pending;
  }
  const survivor = await prisma.user.findUniqueOrThrow({ where: { id: primaryId } });
  assert.equal(survivor.wioaReviewStatus, decision.wioaReviewStatus);
  assert.deepEqual(survivor.wioaReviewedAt, decision.wioaReviewedAt);
  assert.equal(survivor.wioaReviewedByUserId, decision.wioaReviewedByUserId);
  assert.equal(survivor.wioaReviewNotes, decision.wioaReviewNotes);
  assert.equal(survivor.phone, '555-0199');
  assert.equal(survivor.courseraEnrollmentApproved, false);
  const archived = await prisma.user.findUniqueOrThrow({ where: { id: secondaryId } });
  assert.equal(archived.email, `${changedEmail}.merged-${secondaryId}`);
  const log = await prisma.workflowDiagnostic.findFirstOrThrow({ where: { actorUserId: primaryId, workflow: 'member_merge' } });
  assert.equal((log.metadata as { secondaryEmail: string }).secondaryEmail, changedEmail);
});

test('a newer not_eligible beats older verified through the WIOA seat gate', async (t) => {
  const fixture = await makeFixture();
  const { primaryId, secondaryId, organizationId } = fixture;
  t.after(async () => {
    await prisma.wioaReviewSnapshot.deleteMany({ where: { organizationId, userId: { in: [primaryId, secondaryId] } } });
    await cleanup(fixture);
  });
  const reviewedAt = new Date('2026-12-15T00:00:00Z');
  await prisma.user.update({ where: { id: primaryId }, data: {
    wioaReviewStatus: 'verified', wioaReviewedAt: new Date('2026-11-01T00:00:00Z'),
    wioaReviewedByUserId: secondaryId, wioaReviewNotes: 'Earlier approval',
  } });
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: secondaryId }, data: {
      wioaReviewStatus: 'not_eligible', wioaReviewedAt: reviewedAt,
      wioaReviewedByUserId: primaryId, wioaReviewNotes: 'No longer eligible',
    } });
    await recordWioaReviewSnapshot({
      organizationId, userId: secondaryId, source: 'wioa_review', decision: 'not_eligible',
      notes: 'No longer eligible', actorUserId: primaryId,
    }, tx);
  });
  const preview = await previewMerge(fixture);
  const result = await merge(fixture);
  const survivor = await prisma.user.findUniqueOrThrow({ where: { id: primaryId } });
  const lastStaffDecision = await loadLastWioaStaffDecision(prisma, primaryId, organizationId);
  assert.deepEqual(isMemberWioaVerified({ ...survivor, lastStaffDecision }), { ok: false, code: 'WIOA_NOT_ELIGIBLE' });
  assert.equal(lastStaffDecision, 'not_eligible');
  assert.equal(survivor.wioaReviewStatus, 'not_eligible');
  assert.deepEqual(survivor.wioaReviewedAt, reviewedAt);
  assert.equal(survivor.wioaReviewedByUserId, primaryId);
  assert.equal(survivor.wioaReviewNotes, 'No longer eligible');
  for (const field of ['wioaReviewStatus', 'wioaReviewedAt', 'wioaReviewedByUserId', 'wioaReviewNotes']) {
    assert.ok(preview.scalarFieldsToMerge.includes(field) && result.mergedFields.includes(field), field);
  }
});

for (const field of ['subgroupLeader.userId', 'subgroup.leaderId', 'chapter.leaderId']) {
  test(`preview and execution refuse a duplicate holding ${field}`, async (t) => {
    const fixture = await makeFixture();
    const { primaryId, secondaryId, organizationId } = fixture;
    const id = randomUUID();
    t.after(async () => {
      await prisma.chapter.deleteMany({ where: { id, organizationId } });
      await cleanup(fixture);
    });
    if (field === 'chapter.leaderId') {
      await prisma.chapter.create({ data: { id, organizationId, name: 'Chapter', slug: id, leaderId: secondaryId } });
    } else {
      await prisma.subgroup.create({ data: {
        id, name: 'Group', type: 'manager', createdBy: primaryId,
        leaderId: field === 'subgroup.leaderId' ? secondaryId : primaryId,
      } });
      if (field === 'subgroupLeader.userId') {
        await prisma.subgroupLeader.create({ data: { subgroupId: id, userId: secondaryId } });
      }
    }
    const preview = await previewMerge(fixture);
    const reason = field === 'chapter.leaderId' ? /chapter/i : /subgroup/i;
    await assert.rejects(merge(fixture), reason);
    assert.deepEqual(preview.conflicts.map((conflict) => conflict.field), [field]);
    assert.match(preview.conflicts[0].message, reason);
    assert.ok(!preview.relationsToRepoint.some((rel) => `${rel.model}.${rel.field}` === field));
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: secondaryId } })).deletedAt, null);
    if (field === 'chapter.leaderId') {
      assert.equal((await prisma.chapter.findUniqueOrThrow({ where: { id } })).leaderId, secondaryId);
    } else if (field === 'subgroup.leaderId') {
      assert.equal((await prisma.subgroup.findUniqueOrThrow({ where: { id } })).leaderId, secondaryId);
    } else {
      assert.equal((await prisma.subgroupLeader.findFirstOrThrow({ where: { subgroupId: id } })).userId, secondaryId);
    }
  });
}

const reviewFields = {
  wioaReviewStatus: true, wioaReviewedAt: true, wioaReviewedByUserId: true, wioaReviewNotes: true,
} as const;

async function mergeAfterScreening(queued: 'primary' | 'secondary', decision: 'not_eligible' | 'verified' | null) {
  const fixture = await makeFixture();
  const { organizationId, primaryId, secondaryId } = fixture;
  const queuedId = queued === 'primary' ? primaryId : secondaryId;
  const approvedId = queued === 'primary' ? secondaryId : primaryId;
  const approval = {
    wioaReviewStatus: 'verified', wioaReviewedAt: new Date('2026-11-01'),
    wioaReviewedByUserId: primaryId, wioaReviewNotes: 'Earlier approval',
  };
  const pending = {
    wioaReviewStatus: 'pending', wioaReviewedAt: null, wioaReviewedByUserId: null, wioaReviewNotes: null,
  };
  try {
    await prisma.user.update({ where: { id: approvedId }, data: approval });
    await prisma.user.update({ where: { id: queuedId }, data: pending });
    const subject = {
      organizationId, userId: queuedId, memberEmailSnapshot: 'merge@example.invalid',
      memberNameSnapshot: 'Merge', source: 'wioa_review', eligibilitySnapshot: {},
    };
    // The new screening is not a staff decision, nor is an application decision.
    await prisma.wioaReviewSnapshot.createMany({ data: [
      ...(decision ? [{ ...subject, decision, createdAt: new Date('2026-12-20') }] : []),
      { ...subject, decision: 'pending', createdAt: new Date('2026-12-22') },
      { ...subject, source: 'application_decision', decision: 'verified', createdAt: new Date('2026-12-23') },
    ] });
    const preview = await previewMerge(fixture);
    const result = await merge(fixture);
    const live = await prisma.user.findUniqueOrThrow({ where: { id: primaryId }, select: reviewFields });
    const lastStaffDecision = await loadLastWioaStaffDecision(prisma, primaryId, organizationId);
    const gate = isMemberWioaVerified({ ...live, lastStaffDecision });
    assert.deepEqual(gate, decision === null ? { ok: true } : {
      ok: false, code: decision === 'not_eligible' ? 'WIOA_NOT_ELIGIBLE' : 'WIOA_PENDING',
    });
    assert.equal(lastStaffDecision, decision);
    assert.deepEqual(live, decision === null ? approval : pending);
    const changes = (queued === 'secondary') === (decision !== null);
    for (const key of Object.keys(reviewFields)) {
      assert.equal(preview.scalarFieldsToMerge.includes(key), changes, `preview: ${key}`);
      assert.equal(result.mergedFields.includes(key), changes, `execution: ${key}`);
    }
  } finally {
    await prisma.wioaReviewSnapshot.deleteMany({ where: { organizationId } });
    await cleanup(fixture);
  }
}

for (const queued of ['primary', 'secondary'] as const) {
  test(`WIOA resubmission on ${queued} after a refusal blocks an older approval`, async () => {
    await mergeAfterScreening(queued, 'not_eligible');
  });
}

test('WIOA resubmission after approval stays pending, unlike a queue with no staff decision', async () => {
  await mergeAfterScreening('primary', null);
  await mergeAfterScreening('secondary', 'verified');
});

test('a duplicate minor still needs consent on an existing profile; two adults do not', async () => {
  for (const isMinor of [false, true]) {
    const fixture = await makeFixture();
    const { primaryId, secondaryId } = fixture;
    try {
      await prisma.profile.createMany({ data: [{ userId: primaryId }, { userId: secondaryId, isMinor }] });
      await prisma.user.update({ where: { id: secondaryId }, data: { courseraEnrollmentApproved: true } });
      const preview = await previewMerge(fixture);
      const result = await merge(fixture);
      const survivor = await prisma.user.findUniqueOrThrow({
        where: { id: primaryId }, select: { courseraEnrollmentApproved: true, profile: true },
      });
      assert.deepEqual({
        minor: survivor.profile?.isMinor,
        blocked: courseraApprovalBlockedByConsent(survivor.profile),
        approved: survivor.courseraEnrollmentApproved,
        preview: preview.scalarFieldsToMerge.includes('courseraEnrollmentApproved'),
        merged: result.mergedFields.includes('courseraEnrollmentApproved'),
      }, { minor: isMinor, blocked: isMinor, approved: !isMinor, preview: !isMinor, merged: !isMinor });
    } finally {
      await cleanup(fixture);
    }
  }
});

// Start the real merge only once the writer owns its link, then make it wait before the member write.
async function raceLinkWriter<T>(
  fixture: Fixture,
  claim: (tx: Prisma.TransactionClient) => Promise<void>,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  let merging: Promise<PromiseSettledResult<unknown>[]> | undefined;
  const submission = prisma.$transaction(async (tx) => {
    await claim(tx);
    merging = Promise.allSettled([merge(fixture)]);
    await waitForMergeLock(tx, '%tokenized_link%');
    return write(tx);
  });
  // Either session can be the deadlock victim. Observe both before tearing down the fixture.
  const [submitted] = await Promise.allSettled([submission]);
  const [merged] = (await merging) ?? [];
  if (submitted.status === 'rejected') throw submitted.reason;
  assert.ok(merged);
  if (merged.status === 'rejected') throw merged.reason;
  return submitted.value;
}

test('a bound eligibility submission and merge preserve the new pending review', async (t) => {
  const fixture = await makeFixture();
  const { primaryId, secondaryId, organizationId } = fixture;
  const token = randomUUID();
  t.after(async () => {
    await prisma.tokenizedLink.deleteMany({ where: { token } });
    await prisma.applyEligibilityScreening.deleteMany({ where: { organizationId } });
    await cleanup(fixture);
  });
  await prisma.user.update({ where: { id: secondaryId }, data: {
    wioaReviewStatus: 'verified', wioaReviewedAt: new Date('2026-11-01'),
    wioaReviewNotes: 'Prior screening', wioaReviewedByUserId: primaryId,
  } });
  const expected = await prisma.tokenizedLink.create({ data: {
    token, subjectUserId: secondaryId, type: 'eligibility_questionnaire', createdById: primaryId,
    orgId: organizationId, expiresAt: new Date(Date.now() + 60_000),
  } });
  await raceLinkWriter(fixture, async (tx) => {
    assert.ok(await consumeTokenizedLink(expected.id, { tx, expected }));
  }, async (tx) => {
    const member = await lockEligibilityMember(tx, secondaryId, organizationId);
    assert.ok(await saveEligibilityScreening(tx, {
      userId: secondaryId, organizationId: member.organizationId,
      answers: { q1: 'yes', q2: 'no', q3: 'no' }, qualifies: true, yesCount: 1,
    }));
  });
  const link = await prisma.tokenizedLink.findUniqueOrThrow({ where: { token } });
  assert.equal(link.subjectUserId, primaryId);
  assert.ok(link.consumedAt);
  assert.deepEqual(await prisma.user.findUniqueOrThrow({ where: { id: primaryId }, select: reviewFields }), {
    wioaReviewStatus: 'pending', wioaReviewedAt: null, wioaReviewNotes: null, wioaReviewedByUserId: null,
  });
});

for (const profileState of ['existing', 'missing']) {
  test(`guardian submission and merge finish without deadlocking with duplicate profile ${profileState}`, async (t) => {
    const fixture = await makeFixture();
    const { primaryId, secondaryId, organizationId } = fixture;
    const token = randomUUID();
    t.after(async () => {
      await prisma.tokenizedLink.deleteMany({ where: { token } });
      await cleanup(fixture);
    });
    await prisma.profile.create({ data: { userId: primaryId } });
    if (profileState === 'existing') {
      await prisma.profile.create({ data: { userId: secondaryId, isMinor: true } });
    }
    await prisma.tokenizedLink.create({ data: {
      token, subjectUserId: secondaryId, type: 'guardian_consent', createdById: primaryId,
      orgId: organizationId, expiresAt: new Date(Date.now() + 60_000),
    } });
    const submit = <T>(write: (tx: Prisma.TransactionClient) => Promise<T>) =>
      raceLinkWriter(fixture, async (tx) => {
        await tx.$queryRaw`SELECT id FROM tokenized_link WHERE token = ${token} FOR UPDATE`;
      }, write);
    const consent = await persistGuardianConsent({ $transaction: submit as typeof prisma.$transaction }, {
      token, guardianName: 'Guardian', guardianEmail: 'guardian@example.invalid', guardianPhone: null,
    });
    assert.equal(consent.ok, true);
    const link = await prisma.tokenizedLink.findUniqueOrThrow({ where: { token } });
    const profile = await prisma.profile.findUniqueOrThrow({ where: { userId: primaryId } });
    assert.equal(link.subjectUserId, primaryId);
    assert.ok(link.consumedAt);
    assert.equal(profile.isMinor, true);
    assert.equal(profile.parentalConsentGiven, true);
    assert.deepEqual(profile.parentalConsentDate, link.consumedAt);
  });
}

test.after(() => prisma.$disconnect());
