// @vitest-environment node
/**
 * POST /api/member/enroll leftover writes (WAP-165). Unsigned is 401
 * before parse. Invalid JSON is 400 without a catalog lookup. Success
 * currently emails the stored address and interpolates the stored name
 * (pinned). Currently still assigns a WIOA program when staff never
 * decided if a qualifying screening exists (pinned leftover vs the
 * Coursera seat). Throw currently 500 `{ error: 'Internal server error' }`
 * without echo. Last-staff-decision query stays in program-enrollment.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  after: vi.fn((fn: () => unknown) => fn()),
  getUser: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  upsert: vi.fn(),
  findMany: vi.fn(),
  findFirst: vi.fn(),
  executeRaw: vi.fn(),
  getActivePrograms: vi.fn(),
  sendCourseEnrolledEmail: vi.fn(),
  sendPartnerMilestoneEmail: vi.fn(),
  maybeSendCourseKickoffEmail: vi.fn(),
  trackEvent: vi.fn(),
  awardPoints: vi.fn(),
  invalidateMemberState: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
  ensureSelfServeCounselorAssigned: vi.fn(),
  rewardReferralOnEnrollment: vi.fn(),
  cookies: vi.fn(),
  upsertEnrollment: vi.fn(),
}));

vi.mock('next/server', () => ({
  after: h.after,
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
      }),
  },
}));
vi.mock('next/headers', () => ({
  cookies: h.cookies,
}));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(async () => ({ userId: null, orgId: null, role: 'anonymous' })),
  getUser: h.getUser,
}));
vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    user: { findUnique: h.findUnique, update: h.update },
    courseEnrollment: { upsert: h.upsert, findMany: h.findMany, findUnique: vi.fn() },
    wioaReviewSnapshot: { findFirst: h.findFirst },
    $executeRaw: h.executeRaw,
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: typeof prisma) => unknown)(prisma) : Promise.all(arg as unknown[]),
    ),
  };
  return { prisma };
});
vi.mock('@/lib/platform/programCatalog', () => ({
  getActivePrograms: h.getActivePrograms,
  isProgramSlugActiveInCatalog: (programs: Array<{ slug: string }>, slug: string) =>
    programs.some((p) => p.slug === slug),
}));
vi.mock('@/lib/notifications/partner-notify', () => ({
  sendPartnerMilestoneEmail: h.sendPartnerMilestoneEmail,
}));
vi.mock('@/lib/email', () => ({ sendCourseEnrolledEmail: h.sendCourseEnrolledEmail }));
vi.mock('@/lib/coursera/courseKickoff', () => ({
  maybeSendCourseKickoffEmail: h.maybeSendCourseKickoffEmail,
}));
vi.mock('@/lib/events/track', () => ({ trackEvent: h.trackEvent }));
vi.mock('@/lib/member/points', () => ({ awardPoints: h.awardPoints }));
vi.mock('@/lib/member/getMemberState', () => ({ invalidateMemberState: h.invalidateMemberState }));
vi.mock('@/lib/member/referrals', () => ({
  MEMBER_REFERRAL_COOKIE: 'wap_ref',
  rewardReferralOnEnrollment: h.rewardReferralOnEnrollment,
}));
vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: h.logAuditEvent }));
vi.mock('@/lib/counselor/autoAssign', () => ({
  ensureSelfServeCounselorAssigned: h.ensureSelfServeCounselorAssigned,
}));
vi.mock('@/lib/content/programs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/content/programs')>();
  return { ...actual, isCurriculumMigrationPending: () => false };
});
vi.mock('@/lib/member/courseEnrollmentAssignment', () => ({
  upsertEquivalentCourseEnrollment: h.upsertEnrollment,
}));

const { POST } = await import('@/app/api/member/enroll/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440003';
const ENROLLMENT_ID = '550e8400-e29b-41d4-a716-446655440004';

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/member/enroll', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
  );
}

describe('POST /api/member/enroll leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.after.mockImplementation((fn: () => unknown) => fn());
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'session@example.test' });
    h.getActivePrograms.mockResolvedValue([
      { slug: 'tech-support', name: 'Tech Support', static: { title: 'Tech Support', fundingSource: 'WIOA' } },
    ]);
    h.findUnique.mockResolvedValue({
      id: USER_ID,
      enrolledProgram: null,
      wioaReviewStatus: 'pending',
      organizationId: ORG_ID,
      courseEnrollments: [],
      applyEligibilityScreenings: [{ qualifies: true }],
    });
    h.findFirst.mockResolvedValue(null);
    h.findMany.mockResolvedValue([]);
    h.executeRaw.mockResolvedValue(0);
    h.update.mockResolvedValue({
      email: 'stored@example.test',
      fullName: 'Pat Rivera',
      organizationId: ORG_ID,
    });
    h.upsert.mockResolvedValue({
      id: ENROLLMENT_ID,
      userId: USER_ID,
      programSlug: 'tech-support',
      isPrimary: true,
    });
    h.upsertEnrollment.mockResolvedValue({
      id: ENROLLMENT_ID,
      userId: USER_ID,
      programSlug: 'tech-support',
      isPrimary: true,
    });
    h.sendCourseEnrolledEmail.mockResolvedValue(undefined);
    h.sendPartnerMilestoneEmail.mockResolvedValue(undefined);
    h.maybeSendCourseKickoffEmail.mockResolvedValue(undefined);
    h.trackEvent.mockResolvedValue(undefined);
    h.awardPoints.mockResolvedValue(undefined);
    h.invalidateMemberState.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
    h.ensureSelfServeCounselorAssigned.mockResolvedValue(undefined);
    h.rewardReferralOnEnrollment.mockResolvedValue(undefined);
    h.cookies.mockResolvedValue({ get: vi.fn() });
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ programSlug: 'tech-support' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getActivePrograms).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 without a catalog lookup when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.getActivePrograms).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('currently still assigns when staff never decided if a qualifying screening exists', async () => {
    const res = await post({ programSlug: 'tech-support' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, programSlug: 'tech-support' });
    expect(h.findFirst).toHaveBeenCalled();
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.upsertEnrollment).toHaveBeenCalledTimes(1);
  });

  it('emails the stored address and currently interpolates the stored name', async () => {
    const res = await post({ programSlug: 'tech-support' });
    expect(res.status).toBe(200);
    expect(h.sendCourseEnrolledEmail).toHaveBeenCalledExactlyOnceWith({
      to: 'stored@example.test',
      fullName: 'Pat Rivera',
      programName: 'Tech Support',
    });
    expect(JSON.stringify(h.sendCourseEnrolledEmail.mock.calls)).not.toContain('session@example.test');
  });

  it('returns 500 without upstream text when the WIOA history read throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findFirst.mockRejectedValue(new Error('db.internal:5432'));
    const res = await post({ programSlug: 'tech-support' });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Internal server error' });
    expect(text).not.toContain('db.internal');
    expect(h.update).not.toHaveBeenCalled();
    expect(h.sendCourseEnrolledEmail).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
