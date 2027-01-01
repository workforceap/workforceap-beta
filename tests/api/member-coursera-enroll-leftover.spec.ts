// @vitest-environment node
/**
 * POST /api/member/coursera/enroll-in-course leftover gates (WAP-165).
 * Unsigned is 401 before parse. Invalid JSON is 400 without a lookup.
 * Missing courseraCourseId currently "courseraCourseId required" (pinned).
 * No session email currently 400 before org (pinned). Org throw is 403
 * before the member lookup. Currently still invites Coursera with the
 * session email, not the stored user email (pinned leftover). Throw
 * currently 500 `{ error: 'Internal server error' }` without echo.
 * Seat WIOA / last-staff-decision stays in member-coursera-enroll-in-course.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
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
  assignedCourses: vi.fn(),
  programFunding: vi.fn(),
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: h.after,
}));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/auth/server', () => ({ getUser: h.getUser }));
vi.mock('@/lib/tenant/organization', () => ({ getActorOrganizationId: h.getOrg }));
vi.mock('@/lib/tenant/withTenantScope', () => ({ withTenantScope: h.withTenantScope }));
vi.mock('@/lib/coursera/b4bClient', () => ({ getB4BOrgId: () => 'provider-org' }));
vi.mock('@/lib/content/courseraDiscoveredCatalog', () => ({
  DISCOVERED_COURSERA_PROGRAMS: { 'program-one': { courseraProgramId: 'provider-program' } },
}));
vi.mock('@/lib/content/programs', () => ({
  getProgramBySlug: (slug: string) => {
    const fundingSource = h.programFunding(slug) as string | undefined;
    return fundingSource ? { slug, fundingSource } : { slug };
  },
}));
vi.mock('@/lib/member/curriculumAssignment', () => ({
  getProgramCoursesForCurriculumVersion: h.assignedCourses,
}));
vi.mock('@/lib/content/programCurriculumManifest', () => ({
  normalizeCourseraCourseId: (value: string) => value.trim(),
  getProgramCurriculumManifest: () => null,
}));
vi.mock('@/lib/coursera/enrollPort', () => ({
  buildB4BPort: () => ({
    listUsersByEmail: h.listUsersByEmail,
    invite: h.invite,
    createMembership: h.createMembership,
    enroll: h.enroll,
  }),
  writeEnrollAudit: h.audit,
  CourseraRosterIncompleteError: class CourseraRosterIncompleteError extends Error {
    readonly code = 'COURSERA_ROSTER_INCOMPLETE';
    constructor(readonly reason: string) {
      super('Coursera roster lookup did not complete. No invitation was attempted.');
      this.name = 'CourseraRosterIncompleteError';
    }
  },
}));
vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiResponseError: vi.fn(),
  captureApiError: h.capture,
}));

const { POST } = await import('@/app/api/member/coursera/enroll-in-course/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SESSION_EMAIL = 'session@example.test';
const STORED_EMAIL = 'stored@example.test';

const member = {
  id: USER_ID,
  email: STORED_EMAIL,
  fullName: 'Pat Rivera',
  enrolledProgram: 'program-one',
  courseraEnrollmentApproved: true,
  wioaReviewStatus: 'verified',
  courseEnrollments: [{
    id: 'enrollment-one',
    programSlug: 'program-one',
    curriculumVersion: 'legacy-v1',
    isPrimary: true,
    enrolledAt: new Date('2026-08-01'),
  }],
};

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/member/coursera/enroll-in-course', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
  );
}

describe('POST /api/member/coursera/enroll-in-course leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.assignedCourses.mockReturnValue([{ slug: 'course-one', courseraCourseId: 'course-id' }]);
    h.programFunding.mockReturnValue(undefined);
    h.getUser.mockResolvedValue({ id: USER_ID, email: SESSION_EMAIL });
    h.getOrg.mockResolvedValue('tenant-one');
    h.findUser.mockResolvedValue(member);
    h.withTenantScope.mockImplementation(async (_org: string, callback: (db: unknown) => unknown) =>
      callback({ user: { findUnique: h.findUser }, wioaReviewSnapshot: { findFirst: h.findDecision } }));
    h.findDecision.mockResolvedValue(null);
    h.listUsersByEmail.mockResolvedValue(null);
    h.invite.mockResolvedValue({ ok: true, status: 201, data: {} });
    h.createMembership.mockResolvedValue({ ok: true, status: 201, data: {} });
    h.enroll.mockResolvedValue({ ok: true, status: 201, data: {} });
    h.audit.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ courseraCourseId: 'course-id' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getOrg).not.toHaveBeenCalled();
    expect(h.findUser).not.toHaveBeenCalled();
    expect(h.invite).not.toHaveBeenCalled();
  });

  it('returns 400 without a lookup when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.getOrg).not.toHaveBeenCalled();
    expect(h.findUser).not.toHaveBeenCalled();
  });

  it('currently returns "courseraCourseId required" for a missing course id', async () => {
    const res = await post({});
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'courseraCourseId required' });
    expect(h.findUser).not.toHaveBeenCalled();
    expect(h.invite).not.toHaveBeenCalled();
  });

  it('currently returns 400 before org when the session has no email', async () => {
    h.getUser.mockResolvedValue({ id: USER_ID, email: null });
    const res = await post({ courseraCourseId: 'course-id' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'No email on file. Contact your counselor.' });
    expect(h.getOrg).not.toHaveBeenCalled();
    expect(h.findUser).not.toHaveBeenCalled();
  });

  it('returns 403 before the member lookup when org resolution throws', async () => {
    h.getOrg.mockRejectedValue(new Error('org.internal:5432'));
    const res = await post({ courseraCourseId: 'course-id' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.findUser).not.toHaveBeenCalled();
    expect(h.invite).not.toHaveBeenCalled();
  });

  it('currently invites Coursera with the session email, not the stored user email', async () => {
    const res = await post({ courseraCourseId: 'course-id' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'invited' });
    expect(h.listUsersByEmail).toHaveBeenCalledExactlyOnceWith(SESSION_EMAIL);
    expect(h.invite).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        email: SESSION_EMAIL,
        externalId: SESSION_EMAIL,
        fullName: 'Pat Rivera',
      }),
    );
    expect(JSON.stringify(h.invite.mock.calls)).not.toContain(STORED_EMAIL);
  });

  it('returns 500 without upstream text when the WIOA history read throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findDecision.mockRejectedValue(new Error('db.internal:5432'));
    const res = await post({ courseraCourseId: 'course-id' });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Internal server error' });
    expect(text).not.toContain('db.internal');
    expect(h.invite).not.toHaveBeenCalled();
    expect(h.enroll).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
