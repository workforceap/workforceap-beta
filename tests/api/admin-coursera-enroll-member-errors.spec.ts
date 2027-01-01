// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  getSubjectOrg: vi.fn(),
  getActorOrg: vi.fn(),
  findUser: vi.fn(),
  findDecision: vi.fn(),
  getProgram: vi.fn(),
  withTenantScope: vi.fn(),
  listUsersByEmail: vi.fn(),
  invite: vi.fn(),
  createMembership: vi.fn(),
  enroll: vi.fn(),
  audit: vi.fn(),
  capture: vi.fn(),
  RosterIncompleteError: class CourseraRosterIncompleteError extends Error {
    readonly code = 'COURSERA_ROSTER_INCOMPLETE';
    constructor(readonly reason: string) {
      super('Coursera roster lookup did not complete. No invitation was attempted.');
      this.name = 'CourseraRosterIncompleteError';
    }
  },
}));

vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/auth/roles', () => ({ requireAdmin: mocks.requireAdmin, isSuperAdmin: mocks.isSuperAdmin }));
vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: mocks.getActorOrg,
  getSubjectOrganizationId: mocks.getSubjectOrg,
}));
vi.mock('@/lib/tenant/adminSubjectAccess', () => ({ canAdminActInSubjectOrganization: () => true }));
vi.mock('@/lib/tenant/withTenantScope', () => ({ withTenantScope: mocks.withTenantScope }));
vi.mock('@/lib/coursera/b4bClient', () => ({ getB4BOrgId: () => 'provider-org' }));
vi.mock('@/lib/content/courseraDiscoveredCatalog', () => ({
  DISCOVERED_COURSERA_PROGRAMS: { 'program-one': { courseraProgramId: 'provider-program' } },
}));
vi.mock('@/lib/content/programs', () => ({ getProgramBySlug: mocks.getProgram }));
vi.mock('@/lib/member/curriculumAssignment', () => ({
  getProgramCoursesForCurriculumVersion: () => [{ slug: 'course-one', courseraCourseId: 'course-id' }],
}));
vi.mock('@/lib/content/programCurriculumManifest', () => ({
  normalizeCourseraCourseId: (value?: string) => value?.trim() ?? '',
  getProgramCurriculumManifest: () => null,
}));
vi.mock('@/lib/coursera/enrollPort', () => ({
  buildB4BPort: () => ({
    listUsersByEmail: mocks.listUsersByEmail,
    invite: mocks.invite,
    createMembership: mocks.createMembership,
    enroll: mocks.enroll,
  }),
  writeEnrollAudit: mocks.audit,
  CourseraRosterIncompleteError: mocks.RosterIncompleteError,
}));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiResponseError: vi.fn(), captureApiError: mocks.capture }));

import { POST } from '@/app/api/admin/coursera/enroll-member/route';

const member = {
  id: 'member-one',
  email: 'learner@example.invalid',
  fullName: 'Test Learner',
  enrolledProgram: 'program-one',
  courseraEnrollmentApproved: true,
  wioaReviewStatus: 'verified' as string | null,
  courseEnrollments: [{
    id: 'enrollment-one', programSlug: 'program-one', curriculumVersion: 'legacy-v1',
    isPrimary: true, enrolledAt: new Date('2026-08-01'),
    enrolledByAdminId: null as string | null,
  }],
};

function request() {
  return new Request('https://workforceap.invalid/api/admin/coursera/enroll-member', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ memberId: member.id, courseraCourseId: 'course-id' }),
  });
}

describe('admin Coursera enroll-member failure responses', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.getUser.mockResolvedValue({ id: 'admin-one' });
    mocks.requireAdmin.mockResolvedValue(undefined);
    mocks.isSuperAdmin.mockResolvedValue(false);
    mocks.getSubjectOrg.mockResolvedValue('tenant-one');
    mocks.getActorOrg.mockResolvedValue('tenant-one');
    mocks.findUser.mockResolvedValue(member);
    mocks.findDecision.mockResolvedValue(null);
    mocks.getProgram.mockReturnValue({ slug: 'program-one' });
    mocks.withTenantScope.mockImplementation(async (_org, callback) =>
      callback({
        user: { findUnique: mocks.findUser },
        wioaReviewSnapshot: { findFirst: mocks.findDecision },
      }));
    mocks.listUsersByEmail.mockResolvedValue({ membershipProgramIds: ['provider-program'] });
    mocks.enroll.mockResolvedValue({ ok: true, status: 201, data: {} });
    mocks.audit.mockResolvedValue(undefined);
  });

  it('returns 503 COURSERA_ROSTER_INCOMPLETE with fixed copy and never invites', async () => {
    mocks.listUsersByEmail.mockRejectedValue(new mocks.RosterIncompleteError('pagination'));
    const response = await POST(request());
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ code: 'COURSERA_ROSTER_INCOMPLETE' });
    expect(body.error).toMatch(/no invitation was sent/i);
    expect(body.error).toMatch(/try again in a few minutes/i);
    expect(mocks.invite).not.toHaveBeenCalled();
    expect(mocks.createMembership).not.toHaveBeenCalled();
    expect(mocks.enroll).not.toHaveBeenCalled();
    expect(mocks.capture).toHaveBeenCalledWith(
      expect.any(mocks.RosterIncompleteError),
      expect.objectContaining({ route: 'admin/coursera/enroll-member' }),
    );
  });

  it('keeps the detailed provider text for staff on a Coursera 4xx', async () => {
    mocks.enroll.mockResolvedValue({ ok: false, status: 403, error: 'seat limit reached' });
    const response = await POST(request());
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body).toMatchObject({ code: 'B4B_FAILURE', step: 'enroll' });
    expect(body.error).toContain('seat limit reached');
  });

  it('blocks an approved minor after guardian consent is withdrawn, even on a grant', async () => {
    mocks.getProgram.mockReturnValue({ slug: 'program-one', fundingSource: 'Grant' });
    mocks.findUser.mockResolvedValue({ ...member, profile: { isMinor: true, parentalConsentGiven: false } });
    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/guardian consent/i) });
    expect(mocks.findUser).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ profile: { select: { isMinor: true, parentalConsentGiven: true } } }),
    }));
    expect(mocks.listUsersByEmail).not.toHaveBeenCalled();
    expect(mocks.invite).not.toHaveBeenCalled();
    expect(mocks.createMembership).not.toHaveBeenCalled();
    expect(mocks.enroll).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('still enrolls an approved minor with guardian consent', async () => {
    mocks.findUser.mockResolvedValue({ ...member, profile: { isMinor: true, parentalConsentGiven: true } });
    expect((await POST(request())).status).toBe(200);
    expect(mocks.enroll).toHaveBeenCalledOnce();
  });

  describe('WIOA check at the seat (WAP-165)', () => {
    it('blocks an approved member whose WIOA review was recorded as not eligible, before any provider operation', async () => {
      for (const wioaReviewStatus of ['not_eligible', 'needs_info']) {
        mocks.findUser.mockResolvedValue({ ...member, wioaReviewStatus });
        const response = await POST(request());
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: 'WIOA_NOT_ELIGIBLE' });
      }
      expect(mocks.listUsersByEmail).not.toHaveBeenCalled();
      expect(mocks.enroll).not.toHaveBeenCalled();
    });

    it('does not strand an approved member whose review is pending or missing', async () => {
      for (const wioaReviewStatus of ['pending', 'in_review', null]) {
        mocks.findUser.mockResolvedValue({ ...member, wioaReviewStatus });
        expect((await POST(request())).status).toBe(200);
      }
      expect(mocks.enroll).toHaveBeenCalledTimes(3);
    });

    it('lets an admin-assigned program through as an override', async () => {
      mocks.findUser.mockResolvedValue({
        ...member,
        wioaReviewStatus: 'not_eligible',
        courseEnrollments: [{ ...member.courseEnrollments[0], enrolledByAdminId: 'admin-one' }],
      });
      const response = await POST(request());
      expect(response.status).toBe(200);
      expect(mocks.enroll).toHaveBeenCalledTimes(1);
    });

    it('does not apply to a program funded by something other than WIOA', async () => {
      mocks.getProgram.mockReturnValue({ slug: 'program-one', fundingSource: 'Grant' });
      mocks.findUser.mockResolvedValue({ ...member, wioaReviewStatus: 'not_eligible' });
      const response = await POST(request());
      expect(response.status).toBe(200);
      expect(mocks.enroll).toHaveBeenCalledTimes(1);
      expect(mocks.findDecision).not.toHaveBeenCalled();
    });

    describe('last staff decision', () => {
      const pending = () => mocks.findUser.mockResolvedValue({ ...member, wioaReviewStatus: 'pending' });

      it('blocks the seat after a staff not_eligible decision even with counselor approval and a reset (pending) status, with no Coursera call', async () => {
        pending();
        mocks.findDecision.mockResolvedValue({ decision: 'not_eligible' });
        const response = await POST(request());
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: 'WIOA_NOT_ELIGIBLE' });
        expect(mocks.listUsersByEmail).not.toHaveBeenCalled();
        expect(mocks.invite).not.toHaveBeenCalled();
        expect(mocks.createMembership).not.toHaveBeenCalled();
        expect(mocks.enroll).not.toHaveBeenCalled();
      });

      it('allows the seat after a needs_info decision followed by a resubmission', async () => {
        pending();
        mocks.findDecision.mockResolvedValue({ decision: 'needs_info' });
        expect((await POST(request())).status).toBe(200);
        expect(mocks.enroll).toHaveBeenCalledTimes(1);
      });

      it('queries only staff decisions, newest first, in the member organization', async () => {
        pending();
        await POST(request());
        expect(mocks.withTenantScope).toHaveBeenCalledWith('tenant-one', expect.any(Function));
        const args = mocks.findDecision.mock.calls[0]![0];
        expect(args.where).toEqual({
          userId: member.id,
          organizationId: 'tenant-one',
          source: 'wioa_review',
          decision: { in: ['verified', 'not_eligible', 'needs_info'] },
        });
        expect(args.orderBy[0]).toEqual({ createdAt: 'desc' });
      });

      it('a failed history read returns an error with no Coursera call', async () => {
        pending();
        mocks.findDecision.mockRejectedValue(new Error('db down'));
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const response = await POST(request());
        errSpy.mockRestore();
        expect(response.status).toBe(500);
        expect(mocks.enroll).not.toHaveBeenCalled();
      });
    });
  });
});
