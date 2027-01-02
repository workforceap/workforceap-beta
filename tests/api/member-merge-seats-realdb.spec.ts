// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PATCH } from '@/app/api/admin/program-change-requests/[id]/route';
import { POST } from '@/app/api/admin/members/[id]/enrollment-funding/route';
import { POST as adminEnroll } from '@/app/api/admin/coursera/enroll-member/route';
import { POST as memberEnroll } from '@/app/api/member/coursera/enroll-in-course/route';
import { setCourseraEnrollmentApproval } from '@/lib/admin/courseraEnrollmentApproval';
import { buildMergePreview, executeMemberMerge } from '@/lib/admin/memberMerge';
import { prisma } from '@/lib/db/prisma';
import { upsertEquivalentCourseEnrollment } from '@/lib/member/courseEnrollmentAssignment';
import { isMemberWioaVerified } from '@/lib/platform/trainingEnrollmentGate';
import { loadLastWioaStaffDecision, recordWioaReviewSnapshot } from '@/lib/wioa/reviewSnapshot';

const session = vi.hoisted(() => ({ userId: '', orgId: '', role: 'admin' }));
const buildB4BPort = vi.hoisted(() => vi.fn());
vi.mock('@/lib/coursera/enrollPort', () => ({ buildB4BPort, CourseraRosterIncompleteError: class extends Error {} }));
vi.mock('@/lib/notifications/create', () => ({ createNotification: async () => {} }));
vi.mock('@/lib/auth/server', () => ({
  getUser: async () => ({ id: session.userId, email: `${session.userId}@example.invalid` }),
  resolveAuthGucContext: async () => session,
}));
vi.mock('@/lib/member/referrals', () => ({ rewardReferralOnEnrollment: async () => {} }));
vi.mock('@/lib/events/track', () => ({ trackEvent: async () => {} }));
vi.mock('@/lib/audit', async (original) => ({
  ...await original<typeof import('@/lib/audit')>(), auditLog: async () => {},
}));
vi.mock('@/lib/audit/log', () => ({ auditRequestMeta: () => ({}), logAuditEvent: async () => {} }));

const program = 'it-automation-with-python-google';
const previous = 'aws-cloud-technology-amazon';
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const request = (method: string, body: object) => new Request('https://wap.example/api/admin', {
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe.skipIf(process.env.TEST_REAL_DB?.trim() !== '1')('member merge and seat decisions in PostgreSQL', () => {
  let survivor: string;
  let duplicate: string;
  let organizationId: string;
  let admin: string;

  beforeAll(async () => {
    // The contract schema comes from db push, without this partial unique index.
    await prisma.$executeRaw`CREATE UNIQUE INDEX IF NOT EXISTS course_enrollments_user_primary_uidx
      ON course_enrollments (user_id) WHERE is_primary = true`;
  });

  beforeEach(async () => {
    survivor = randomUUID();
    duplicate = randomUUID();
    admin = randomUUID();
    const slug = `merge-seat-${randomUUID()}`;
    organizationId = randomUUID();
    await prisma.organization.create({ data: { id: organizationId, name: slug, slug } });
    Object.assign(session, { userId: admin, orgId: organizationId, role: 'admin' });
    await prisma.user.createMany({ data: [survivor, duplicate, admin].map((id) => ({
      id, organizationId, email: `${id}@example.invalid`, fullName: 'Seat fixture',
    })) });
    await prisma.profile.createMany({ data: [
      { userId: admin, role: 'admin' }, { userId: survivor }, { userId: duplicate },
    ] });
  });

  afterEach(async () => {
    await prisma.wioaReviewSnapshot.deleteMany({ where: { organizationId } });
    await prisma.workflowDiagnostic.deleteMany({ where: { actorUserId: admin } });
    await prisma.courseEnrollment.deleteMany({ where: { organizationId } });
    await prisma.user.deleteMany({ where: { organizationId } });
    await prisma.organization.delete({ where: { id: organizationId } });
  });

  const merge = () => prisma.$transaction((tx) => executeMemberMerge(tx, survivor, duplicate, admin));
  const member = () => prisma.user.findUniqueOrThrow({ where: { id: survivor }, include: { profile: true, courseEnrollments: true } });
  const pending = () => prisma.programChangeRequest.create({ data: {
    userId: duplicate, requestedProgramSlug: program, reason: 'Program change',
  } });
  const approve = (id: string) => PATCH(request('PATCH', { status: 'APPROVED' }), context(id));
  const lockedSeat = {
    courseraEnrollmentApproved: false, courseraEnrollmentApprovedAt: null, courseraEnrollmentApprovedById: null,
  };
  const noApproval = {
    ...lockedSeat, profile: { isMinor: true, parentalConsentGiven: false },
  };

  it('refuses approval of a repointed request when only the duplicate was marked minor', async () => {
    const { id } = await pending();
    await prisma.profile.update({ where: { userId: duplicate }, data: { isMinor: true } });
    await merge();
    const response = await approve(id);
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/guardian consent/i);
    expect(await prisma.programChangeRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({
      userId: survivor, status: 'PENDING', reviewedAt: null, reviewedById: null,
    });
    expect(await member()).toMatchObject({ ...noApproval, enrolledProgram: null, courseEnrollments: [] });
  });

  it('moves an approved program but not its seat after consent is withdrawn before merge', async () => {
    const { id } = await pending();
    await prisma.profile.update({ where: { userId: duplicate }, data: { isMinor: true, parentalConsentGiven: true } });
    expect((await approve(id)).status).toBe(200);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: duplicate } })).toMatchObject({
      courseraEnrollmentApproved: true, courseraEnrollmentApprovedById: admin, enrolledProgram: program,
    });
    await prisma.profile.update({ where: { userId: duplicate }, data: { parentalConsentGiven: false } });
    await merge();
    expect(await member()).toMatchObject({ ...noApproval, enrolledProgram: program,
      courseEnrollments: [{ programSlug: program, isPrimary: true, enrolledByAdminId: admin }],
    });
    expect(await prisma.programChangeRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({ userId: survivor, status: 'APPROVED' });
  });

  it('rejects a form opened without a primary before merge and accepts only the displayed enrollment', async () => {
    const { id } = await pending();
    expect((await approve(id)).status).toBe(200);
    const expectedEnrollmentId = (await member()).courseEnrollments[0]?.id ?? null;
    expect(expectedEnrollmentId).toBeNull();
    await merge();
    const before = await member();
    const [enrollment] = before.courseEnrollments;
    expect(enrollment).toMatchObject({ programSlug: program, isPrimary: true, fundingSource: null });
    const save = (expectedId: string | null) => POST(request('POST', {
      expectedEnrollmentId: expectedId, fundingSource: 'GRANT', workspaceEmail: 'student@example.invalid',
    }), context(survivor));
    const stale = await save(expectedEnrollmentId);
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toMatch(/enrollment changed/i);
    expect(await member()).toEqual(before);
    expect((await save(enrollment.id)).status).toBe(200);
    expect((await member()).courseEnrollments).toMatchObject([{ id: enrollment.id, programSlug: program, fundingSource: 'GRANT' }]);
  });

  const approvedAt = new Date('2026-12-01');
  async function assignApprovedProgram() {
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: duplicate }, data: {
        enrolledProgram: previous, courseraEnrollmentApproved: true,
        courseraEnrollmentApprovedAt: approvedAt, courseraEnrollmentApprovedById: admin,
      } });
      await upsertEquivalentCourseEnrollment(tx, { userId: duplicate, programSlug: previous,
        create: { organizationId, isPrimary: true, curriculumVersion: 'legacy-v1', enrolledByAdminId: admin }, update: {},
      });
    });
  }

  async function review(userId: string, decision: 'verified' | 'not_eligible', at = new Date('2026-12-03')) {
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { wioaReviewStatus: decision, wioaReviewedAt: at } });
      await recordWioaReviewSnapshot({ organizationId, userId, source: 'wioa_review',
        decision, notes: 'Staff decision', actorUserId: admin }, tx);
      // Fix the order across accounts without relying on the speed of two transactions.
      await tx.wioaReviewSnapshot.updateMany({ where: { organizationId, userId }, data: { createdAt: at } });
    });
  }

  async function previewAndMerge() {
    const preview = await prisma.$transaction((tx) => buildMergePreview(tx, survivor, duplicate));
    const result = await merge();
    return {
      preview, result,
      approvalChanges: preview.scalarFieldsToMerge.filter((field) => field.startsWith('courseraEnrollmentApproved')),
      saved: await member(),
    };
  }

  async function expectRoutesBlocked(code: string) {
    buildB4BPort.mockClear();
    const staff = await adminEnroll(request('POST', { memberId: survivor }));
    expect(staff.status).toBe(409);
    expect(await staff.json()).toMatchObject({ code });
    Object.assign(session, { userId: survivor, role: 'member' });
    const self = await memberEnroll(request('POST', { courseraCourseId: '-N8vIjSrEeuqnBLYBE3j1Q' }));
    expect(self.status).toBe(403);
    expect(await self.json()).toMatchObject({ code });
    expect(buildB4BPort).not.toHaveBeenCalled();
  }

  async function expectFreshApprovalRequired(wasApproved: boolean) {
    const { approvalChanges, saved, preview, result } = await previewAndMerge();
    expect(saved).toMatchObject({ ...lockedSeat, enrolledProgram: previous, wioaReviewStatus: 'not_eligible',
      courseEnrollments: [{ programSlug: previous, isPrimary: true, enrolledByAdminId: admin }],
    });
    expect(preview.seatApprovalRemoved).toBe(wasApproved);
    expect(approvalChanges).toEqual([]);
    if (wasApproved) expect(result.mergedFields).toEqual(expect.arrayContaining(Object.keys(lockedSeat)));
    await expectRoutesBlocked('NOT_APPROVED');

    Object.assign(session, { userId: admin, role: 'admin' });
    expect(await setCourseraEnrollmentApproval({ memberId: survivor, approved: true, orgId: organizationId,
      actorUserId: admin, actorRole: 'admin', requestMeta: {},
    })).toMatchObject({ ok: true, approved: true });
    const approved = await member();
    expect(approved).toMatchObject({ courseraEnrollmentApproved: true, courseraEnrollmentApprovedById: admin,
      courseraEnrollmentApprovedAt: expect.any(Date) });
    const lastStaffDecision = await loadLastWioaStaffDecision(prisma, survivor, organizationId);
    expect(lastStaffDecision).toBe('not_eligible');
    const input = { wioaReviewStatus: approved.wioaReviewStatus, lastStaffDecision };
    expect(isMemberWioaVerified(input)).toEqual({ ok: false, code: 'WIOA_NOT_ELIGIBLE' });
    expect(isMemberWioaVerified({ ...input, enrolledByAdminId: approved.courseEnrollments[0].enrolledByAdminId })).toEqual({ ok: true });
  }

  it('moves the admin assignment but requires fresh approval on both enrollment routes after refusal', async () => {
    await assignApprovedProgram();
    await review(survivor, 'not_eligible');
    await expectFreshApprovalRequired(false);
  });

  it('does not inherit approval when the duplicate has the newer refusal', async () => {
    await assignApprovedProgram();
    await review(survivor, 'verified', new Date('2026-12-02'));
    await review(duplicate, 'not_eligible');
    const { approvalChanges, saved } = await previewAndMerge();
    expect(saved).toMatchObject({ ...lockedSeat, wioaReviewStatus: 'not_eligible' });
    expect(approvalChanges).toEqual([]);
    expect(await loadLastWioaStaffDecision(prisma, survivor, organizationId)).toBe('not_eligible');
  });

  it('keeps approval locked when a survivor resubmits after refusal', async () => {
    await assignApprovedProgram();
    await review(survivor, 'not_eligible');
    await prisma.user.update({ where: { id: survivor }, data: { wioaReviewStatus: 'pending', wioaReviewedAt: null } });
    const { approvalChanges, saved } = await previewAndMerge();
    expect(saved).toMatchObject({ ...lockedSeat, wioaReviewStatus: 'pending' });
    expect(approvalChanges).toEqual([]);
    expect(await loadLastWioaStaffDecision(prisma, survivor, organizationId)).toBe('not_eligible');
  });

  it('inherits approval when the winning review is verified', async () => {
    await assignApprovedProgram();
    await review(survivor, 'not_eligible', new Date('2026-12-02'));
    await review(duplicate, 'verified');
    const { approvalChanges, saved } = await previewAndMerge();
    expect(saved).toMatchObject({ courseraEnrollmentApproved: true, wioaReviewStatus: 'verified',
      courseraEnrollmentApprovedAt: approvedAt, courseraEnrollmentApprovedById: admin });
    expect(approvalChanges).toContain('courseraEnrollmentApproved');
  });

  const existing = () => ({ courseraEnrollmentApproved: true, courseraEnrollmentApprovedAt: new Date('2026-11-15'),
    courseraEnrollmentApprovedById: admin });

  async function approveSurvivor() {
    await assignApprovedProgram();
    await prisma.user.update({ where: { id: survivor }, data: existing() });
  }

  it('removes existing approval when the survivor was refused and an admin assignment moves', async () => {
    await approveSurvivor();
    await review(survivor, 'not_eligible');
    await expectFreshApprovalRequired(true);
  });

  it('removes existing approval when the duplicate carries the newer refusal and admin assignment', async () => {
    await approveSurvivor();
    await review(survivor, 'verified', new Date('2026-12-02'));
    await review(duplicate, 'not_eligible');
    await expectFreshApprovalRequired(true);
  });

  async function expectApprovalKept() {
    const { preview, result, saved, approvalChanges } = await previewAndMerge();
    expect(saved).toMatchObject(existing());
    expect(preview.seatApprovalRemoved).toBe(false);
    expect(approvalChanges).toEqual([]);
    expect(result.mergedFields.filter((field) => field.startsWith('courseraEnrollmentApproved'))).toEqual([]);
    return saved;
  }

  it('keeps approval but both routes refuse a self-enrolled program after refusal', async () => {
    await approveSurvivor();
    await review(survivor, 'not_eligible');
    await prisma.courseEnrollment.updateMany({ where: { userId: duplicate }, data: { enrolledByAdminId: null } });
    const saved = await expectApprovalKept();
    expect(saved.courseEnrollments).toMatchObject([{ programSlug: previous, enrolledByAdminId: null }]);
    await expectRoutesBlocked('WIOA_NOT_ELIGIBLE');
  });

  it('keeps approval when the assigned program stays on the duplicate after a collision', async () => {
    await approveSurvivor();
    await review(survivor, 'not_eligible');
    await prisma.user.update({ where: { id: survivor }, data: { enrolledProgram: previous } });
    await upsertEquivalentCourseEnrollment(prisma, { userId: survivor, programSlug: previous,
      create: { organizationId, isPrimary: true, curriculumVersion: 'legacy-v1' }, update: {},
    });
    const saved = await expectApprovalKept();
    expect(saved.courseEnrollments).toMatchObject([{ programSlug: previous, enrolledByAdminId: null }]);
    expect(await prisma.courseEnrollment.findMany({ where: { userId: duplicate } }))
      .toMatchObject([{ programSlug: previous, enrolledByAdminId: admin }]);
    await expectRoutesBlocked('WIOA_NOT_ELIGIBLE');
  });

  it('keeps the original approval stamps when the winning review is verified', async () => {
    await approveSurvivor();
    await review(survivor, 'not_eligible', new Date('2026-12-02'));
    await review(duplicate, 'verified');
    const saved = await expectApprovalKept();
    expect(saved.wioaReviewStatus).toBe('verified');
    expect(saved.courseEnrollments).toMatchObject([{ programSlug: previous, enrolledByAdminId: admin }]);
  });
});
