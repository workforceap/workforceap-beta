// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  after: vi.fn(),
  getUser: vi.fn(),
  getOrg: vi.fn(),
  findUser: vi.fn(),
  findDecision: vi.fn(),
  withTenantScope: vi.fn(),
  listUsersByEmail: vi.fn(),
  invite: vi.fn(),
  createMembership: vi.fn(),
  enroll: vi.fn(),
  audit: vi.fn(),
  capture: vi.fn(),
  mappings: vi.fn(),
  sync: vi.fn(),
  manifest: vi.fn(),
  assignedCourses: vi.fn(),
  programFunding: vi.fn(),
  RosterIncompleteError: class CourseraRosterIncompleteError extends Error {
    readonly code = 'COURSERA_ROSTER_INCOMPLETE';
    constructor(readonly reason: string) {
      super('Coursera roster lookup did not complete. No invitation was attempted.');
      this.name = 'CourseraRosterIncompleteError';
    }
  },
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: mocks.after,
}));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/tenant/organization', () => ({ getActorOrganizationId: mocks.getOrg }));
vi.mock('@/lib/tenant/withTenantScope', () => ({ withTenantScope: mocks.withTenantScope }));
vi.mock('@/lib/coursera/b4bClient', () => ({ getB4BOrgId: () => 'provider-org' }));
vi.mock('@/lib/content/courseraDiscoveredCatalog', () => ({
  DISCOVERED_COURSERA_PROGRAMS: { 'program-one': { courseraProgramId: 'provider-program' }, 'program-two': { courseraProgramId: 'provider-secondary' } },
}));
vi.mock('@/lib/content/programs', () => ({
  getProgramBySlug: (slug: string) => {
    const fundingSource = mocks.programFunding(slug) as string | undefined;
    return fundingSource ? { slug, fundingSource } : { slug };
  },
}));
vi.mock('@/lib/member/curriculumAssignment', () => ({
  getProgramCoursesForCurriculumVersion: mocks.assignedCourses,
}));
vi.mock('@/lib/content/programCurriculumManifest', () => ({
  normalizeCourseraCourseId: (value: string) => value.trim(),
  getProgramCurriculumManifest: mocks.manifest,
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
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiResponseError: vi.fn(),  captureApiError: mocks.capture }));
vi.mock('@/lib/xapi/mappings', () => ({ listCourseraIdentityMappingsForUser: mocks.mappings }));
vi.mock('@/lib/coursera/syncUserFromB4B', () => ({ syncUserFromB4B: mocks.sync }));

import { POST } from '@/app/api/member/coursera/enroll-in-course/route';

function request(courseId = 'course-id', programSlug?: string) {
  return new Request('https://workforceap.invalid/api/member/coursera/enroll-in-course', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ courseraCourseId: courseId, ...(programSlug ? { programSlug } : {}) }),
  });
}

const member = {
  id: 'member-one',
  email: 'learner@example.invalid',
  fullName: 'Test Learner',
  enrolledProgram: 'program-one',
  courseraEnrollmentApproved: true,
  wioaReviewStatus: 'verified',
  courseEnrollments: [{
    id: 'enrollment-one', programSlug: 'program-one', curriculumVersion: 'legacy-v1',
    isPrimary: true, enrolledAt: new Date('2026-08-01'),
  }],
};

function scheduledRefresh(): () => Promise<void> {
  expect(mocks.after).toHaveBeenCalledTimes(1);
  return mocks.after.mock.calls[0]![0] as () => Promise<void>;
}

describe('member Coursera enrollment and independent progress refresh', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.assignedCourses.mockReturnValue([{ slug: 'course-one', courseraCourseId: 'course-id' }]);
    mocks.getUser.mockResolvedValue({ id: member.id, email: member.email });
    mocks.getOrg.mockResolvedValue('tenant-one');
    mocks.findUser.mockResolvedValue(member);
    mocks.withTenantScope.mockImplementation(async (_org, callback) =>
      callback({ user: { findUnique: mocks.findUser }, wioaReviewSnapshot: { findFirst: mocks.findDecision } }));
    mocks.findDecision.mockResolvedValue(null);
    mocks.listUsersByEmail.mockResolvedValue({ membershipProgramIds: ['provider-program'] });
    mocks.enroll.mockResolvedValue({ ok: true, status: 201, data: {} });
    mocks.invite.mockResolvedValue({ ok: true, status: 201, data: {} });
    mocks.createMembership.mockResolvedValue({ ok: true, status: 201, data: {} });
    mocks.audit.mockResolvedValue(undefined);
    mocks.mappings.mockResolvedValue([]);
    // This library may resolve even with partial results. The route must not
    // turn its resolution into a claim that all progress is synchronized.
    mocks.sync.mockResolvedValue({ ok: true, mapped: { courseProgressUpserted: 0 } });
  });

  it('refuses an approved minor without guardian consent before any Coursera operation', async () => {
    mocks.findUser.mockResolvedValue({ ...member, profile: { isMinor: true, parentalConsentGiven: false } });
    const response = await POST(request());
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      code: 'MINOR_CONSENT_REQUIRED',
      error: expect.stringMatching(/guardian consent/i),
    });
    expect(mocks.findUser).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ profile: { select: { isMinor: true, parentalConsentGiven: true } } }),
    }));
    expect(mocks.listUsersByEmail).not.toHaveBeenCalled();
    expect(mocks.invite).not.toHaveBeenCalled();
    expect(mocks.createMembership).not.toHaveBeenCalled();
    expect(mocks.enroll).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'a minor with guardian consent', profile: { isMinor: true, parentalConsentGiven: true } },
    { label: 'an adult without guardian consent', profile: { isMinor: false, parentalConsentGiven: false } },
  ])('enrolls $label with prior approval', async ({ profile }) => {
    mocks.findUser.mockResolvedValue({ ...member, profile });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'enrolled' });
    expect(mocks.enroll).toHaveBeenCalledOnce();
  });

  it('enrolls a selected secondary program using its stored curriculum and provider program', async () => {
    mocks.findUser.mockResolvedValue({ ...member, courseEnrollments: [...member.courseEnrollments, {
      id: 'secondary', programSlug: 'program-two', curriculumVersion: 'legacy-v1', isPrimary: false, enrolledAt: new Date(),
    }] });
    mocks.listUsersByEmail.mockResolvedValue({ membershipProgramIds: ['provider-secondary'] });
    const result = await POST(request('course-id', 'program-two'));
    expect(result.status).toBe(200);
    expect(mocks.assignedCourses).toHaveBeenCalledWith({ slug: 'program-two' }, 'legacy-v1');
    expect(mocks.enroll).toHaveBeenCalledWith(expect.objectContaining({ programId: 'provider-secondary' }));
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'tenant-one', targetUserId: member.id }));
  });

  it('rejects a program outside the member assignments before any provider operation', async () => {
    const result = await POST(request('course-id', 'program-two'));
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({ code: 'PROGRAM_NOT_ENROLLED' });
    expect(mocks.listUsersByEmail).not.toHaveBeenCalled();
  });

  it('retains explicit selection of the legacy primary when no enrollment rows exist', async () => {
    mocks.findUser.mockResolvedValue({ ...member, courseEnrollments: [] });
    const result = await POST(request('course-id', 'program-one'));
    expect(result.status).toBe(200);
    expect(mocks.assignedCourses).toHaveBeenCalledWith({ slug: 'program-one' }, 'legacy-v1');
  });

  it('does not revive a stale legacy program when a different primary enrollment exists', async () => {
    mocks.findUser.mockResolvedValue({ ...member, enrolledProgram: 'program-two' });
    const result = await POST(request('course-id', 'program-two'));
    expect(result.status).toBe(400);
    expect(mocks.listUsersByEmail).not.toHaveBeenCalled();
  });

  it('returns provider acceptance and only a requested refresh before background work runs', async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'enrolled', sync: { status: 'requested' } });
    expect(mocks.enroll).toHaveBeenCalledTimes(1);
    expect(mocks.sync).not.toHaveBeenCalled();
    const runRefresh = scheduledRefresh();
    await expect(runRefresh()).resolves.toBeUndefined();
    expect(mocks.sync).toHaveBeenCalledWith({
      email: member.email, wapUserId: member.id, orgId: 'tenant-one',
      enrolledByAdmin: null, existingEnrolledProgram: 'program-one',
    });
    expect(mocks.capture).not.toHaveBeenCalled();
  });

  it('preserves membership creation followed by enrollment and requests one refresh', async () => {
    mocks.listUsersByEmail.mockResolvedValue({ membershipProgramIds: [] });
    const response = await POST(request());
    expect(await response.json()).toMatchObject({
      status: 'membership-created-and-enrolled', sync: { status: 'requested' },
    });
    expect(mocks.createMembership).toHaveBeenCalledTimes(1);
    expect(mocks.enroll).toHaveBeenCalledTimes(1);
    scheduledRefresh();
  });

  it('does not claim an invitation is a course enrollment or schedule sync for it', async () => {
    mocks.listUsersByEmail.mockResolvedValue(null);
    const response = await POST(request());
    expect(await response.json()).toMatchObject({ status: 'invited', sync: { status: 'not_requested' } });
    expect(mocks.invite).toHaveBeenCalledTimes(1);
    expect(mocks.enroll).not.toHaveBeenCalled();
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it('preserves already-enrolled provider recognition without adding a sync', async () => {
    mocks.enroll.mockResolvedValue({ ok: false, status: 409, error: 'ALREADY_ENROLLED' });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'already-enrolled', sync: { status: 'not_requested' },
    });
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it('never schedules refresh or claims acceptance when the provider rejects enrollment', async () => {
    mocks.enroll.mockResolvedValue({ ok: false, status: 503, error: 'provider unavailable' });
    const response = await POST(request());
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ code: 'COURSERA_UNAVAILABLE' });
    expect(mocks.after).not.toHaveBeenCalled();
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it('keeps accepted enrollment successful when refresh scheduling and its telemetry fail', async () => {
    mocks.after.mockImplementation(() => { throw new Error('secret provider detail'); });
    mocks.capture.mockImplementation(() => { throw new Error('telemetry down'); });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'enrolled', sync: { status: 'failed_to_start' } });
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it('contains background sync rejection and reports only sanitized diagnostic context', async () => {
    const sensitiveDetail = 'token=not-real email=private@example.invalid';
    mocks.sync.mockRejectedValue(new Error(sensitiveDetail));
    const response = await POST(request());
    expect(response.status).toBe(200);
    await expect(scheduledRefresh()()).resolves.toBeUndefined();
    expect(mocks.capture).toHaveBeenCalledTimes(1);
    const [error, context] = mocks.capture.mock.calls[0]!;
    expect((error as Error).message).not.toContain(sensitiveDetail);
    expect(context).toMatchObject({
      userId: member.id, extra: { stage: 'progress_refresh_failed' },
    });
    expect(JSON.stringify(context)).not.toContain(member.email);
  });

  it('contains a telemetry outage after background rejection', async () => {
    mocks.sync.mockRejectedValue(new Error('sync failed'));
    mocks.capture.mockImplementation(() => { throw new Error('telemetry down'); });
    const response = await POST(request());
    expect(response.status).toBe(200);
    await expect(scheduledRefresh()()).resolves.toBeUndefined();
  });

  it('preserves accepted enrollment when audit persistence and telemetry both fail', async () => {
    mocks.audit.mockRejectedValue(new Error('audit unavailable'));
    mocks.capture.mockImplementation(() => { throw new Error('telemetry down'); });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'enrolled', sync: { status: 'requested' } });
  });

  it('retains the email fallback after mapping failure while reporting that degradation', async () => {
    mocks.mappings.mockRejectedValue(new Error('mapping unavailable'));
    mocks.capture.mockImplementation(() => { throw new Error('telemetry down'); });
    await POST(request());
    await expect(scheduledRefresh()()).resolves.toBeUndefined();
    expect(mocks.sync).toHaveBeenCalledWith(expect.objectContaining({ email: member.email }));
    expect(mocks.capture).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({
      extra: { stage: 'mapping_lookup_failed' },
    }));
  });

  it('uses the existing mapped Coursera email when one is available', async () => {
    mocks.mappings.mockResolvedValue([{ courseraEmail: 'CourseAccount@Example.invalid' }]);
    await POST(request());
    await scheduledRefresh()();
    expect(mocks.sync).toHaveBeenCalledWith(expect.objectContaining({ email: 'courseaccount@example.invalid' }));
  });

  it('leaves the counselor approval gate in place', async () => {
    mocks.findUser.mockResolvedValue({ ...member, courseraEnrollmentApproved: false });
    const response = await POST(request());
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'NOT_APPROVED' });
    expect(mocks.listUsersByEmail).not.toHaveBeenCalled();
    expect(mocks.after).not.toHaveBeenCalled();
  });

  describe('WIOA check at the seat (WAP-165)', () => {
    it('blocks an approved member whose WIOA review was recorded as not eligible, before any provider operation', async () => {
      for (const wioaReviewStatus of ['not_eligible', 'needs_info']) {
        mocks.findUser.mockResolvedValue({ ...member, wioaReviewStatus });
        const response = await POST(request());
        expect(response.status).toBe(403);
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
      mocks.programFunding.mockReturnValue('Grant');
      mocks.findUser.mockResolvedValue({ ...member, wioaReviewStatus: 'not_eligible' });
      const response = await POST(request());
      expect(response.status).toBe(200);
      expect(mocks.enroll).toHaveBeenCalledTimes(1);
    });

    describe('last staff decision', () => {
      const pending = () => mocks.findUser.mockResolvedValue({ ...member, wioaReviewStatus: 'pending' });

      it('blocks the seat after a staff not_eligible decision even with counselor approval and a reset (pending) status, with no Coursera call', async () => {
        pending();
        mocks.findDecision.mockResolvedValue({ decision: 'not_eligible' });
        const response = await POST(request());
        expect(response.status).toBe(403);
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

      it('allows the seat when a newer verified decision follows an earlier not_eligible one', async () => {
        pending();
        mocks.findDecision.mockResolvedValue({ decision: 'verified' });
        expect((await POST(request())).status).toBe(200);
      });

      it('queries only staff decisions (pending and in_review rows cannot clear not_eligible), newest first, in the member organization', async () => {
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

      it('an admin-assigned program and a verified status are unaffected by an earlier not_eligible decision', async () => {
        mocks.findDecision.mockResolvedValue({ decision: 'not_eligible' });
        expect((await POST(request())).status).toBe(200);
        mocks.findUser.mockResolvedValue({
          ...member,
          wioaReviewStatus: 'pending',
          courseEnrollments: [{ ...member.courseEnrollments[0], enrolledByAdminId: 'admin-one' }],
        });
        expect((await POST(request())).status).toBe(200);
      });

      it('a grant-funded program does not read the review history', async () => {
        mocks.programFunding.mockReturnValue('Grant');
        pending();
        mocks.findDecision.mockResolvedValue({ decision: 'not_eligible' });
        expect((await POST(request())).status).toBe(200);
        expect(mocks.findDecision).not.toHaveBeenCalled();
      });

      it('a failed history read returns an error with no Coursera call', async () => {
        pending();
        mocks.findDecision.mockRejectedValue(new Error('db down'));
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const response = await POST(request());
        errSpy.mockRestore();
        expect(response.status).toBe(500);
        expect(mocks.listUsersByEmail).not.toHaveBeenCalled();
        expect(mocks.invite).not.toHaveBeenCalled();
        expect(mocks.createMembership).not.toHaveBeenCalled();
        expect(mocks.enroll).not.toHaveBeenCalled();
      });
    });
  });

  it('leaves the approved curriculum validation gate in place', async () => {
    mocks.manifest.mockReturnValue({ externalTrack: { status: 'pending', collectionId: null } });
    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'CURRICULUM_TRACK_PENDING' });
    expect(mocks.listUsersByEmail).not.toHaveBeenCalled();
    expect(mocks.after).not.toHaveBeenCalled();
  });

  describe('failure responses are fixed, actionable and never echo provider text', () => {
    const providerDetail = 'secret provider detail';

    it('maps a Coursera 4xx rejection to fixed counselor copy without provider or internal text', async () => {
      mocks.enroll.mockResolvedValue({ ok: false, status: 403, error: providerDetail });
      const response = await POST(request());
      expect(response.status).toBe(502);
      const raw = await response.text();
      expect(raw).not.toContain(providerDetail);
      expect(raw).not.toContain('[enroll-state]');
      const body = JSON.parse(raw);
      expect(body).toMatchObject({ code: 'COURSERA_ENROLL_REJECTED', step: 'enroll' });
      expect(body.error).toMatch(/counselor/i);
      expect(body.error).not.toMatch(/notified/i);
      expect(mocks.capture).toHaveBeenCalledTimes(1);
      expect(mocks.after).not.toHaveBeenCalled();
    });

    it('maps a transport failure (status 0) to fixed retry copy', async () => {
      mocks.listUsersByEmail.mockResolvedValue(null);
      mocks.invite.mockResolvedValue({ ok: false, status: 0, error: `fetch failed: ${providerDetail}` });
      const response = await POST(request());
      expect(response.status).toBe(502);
      const raw = await response.text();
      expect(raw).not.toContain(providerDetail);
      expect(raw).not.toContain('[enroll-state]');
      const body = JSON.parse(raw);
      expect(body).toMatchObject({ code: 'COURSERA_UNAVAILABLE', step: 'invite' });
      expect(body.error).toMatch(/try again/i);
    });

    it('returns 503 COURSERA_ROSTER_INCOMPLETE and never invites when the roster scan is incomplete', async () => {
      mocks.listUsersByEmail.mockRejectedValue(new mocks.RosterIncompleteError('page_limit'));
      const response = await POST(request());
      expect(response.status).toBe(503);
      const body = await response.json();
      expect(body).toMatchObject({ code: 'COURSERA_ROSTER_INCOMPLETE' });
      expect(body.error).toMatch(/no invitation was sent/i);
      expect(body.error).toMatch(/try again/i);
      expect(mocks.invite).not.toHaveBeenCalled();
      expect(mocks.createMembership).not.toHaveBeenCalled();
      expect(mocks.enroll).not.toHaveBeenCalled();
      expect(mocks.capture).toHaveBeenCalledTimes(1);
      expect(mocks.after).not.toHaveBeenCalled();
    });
  });
});
