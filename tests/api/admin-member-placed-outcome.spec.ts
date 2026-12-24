// @vitest-environment node
/**
 * POST /api/admin/members/[id]/placed-outcome writes WIOA placement PII
 * (employer, title, salary, funding) onto a tenant member. Unsigned is
 * 401 before SQL. Non-admin is 403 before org. The route currently looks
 * up the member before parse (pinned). Partner-email / points stay in
 * admin-member-placed-outcome-partner-email.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  findPrior: vi.fn(),
  upsert: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {},
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  isAdmin: h.isAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({
        user: { findFirst: h.findFirst },
        placementRecord: { findUnique: h.findPrior, upsert: h.upsert },
      }),
    ),
  },
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  auditRequestMeta: vi.fn(() => ({})),
  logAuditEvent: vi.fn(async () => undefined),
}));
vi.mock('@/lib/events/track', () => ({ trackEvent: vi.fn(async () => undefined) }));
vi.mock('@/lib/member/points', () => ({ awardPoints: vi.fn(async () => undefined) }));
vi.mock('@/lib/notifications/partner-notify', () => ({
  sendPartnerMilestoneEmail: vi.fn(async () => undefined),
}));

const { POST } = await import('@/app/api/admin/members/[id]/placed-outcome/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';
const PLACED_AT = '2026-09-25T12:00:00.000Z';

function placementRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'placement-1',
    userId: MEMBER_ID,
    employerName: 'Example Co',
    jobTitle: 'Help Desk Analyst',
    salaryOffered: 52000,
    placedAt: new Date(PLACED_AT),
    programSlug: 'digital-literacy-empowerment-class',
    notes: 'Verified start',
    wageAtFollowUp: 54000,
    retentionStatus: 'employed',
    startDateVerified: true,
    fundingSource: 'WIOA',
    grantReportingNotes: 'Q1',
    retentionDecision: 'retained',
    ...overrides,
  };
}

function post(body: unknown, id = MEMBER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/members/${id}/placed-outcome`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ id }) },
  );
}

const validBody = {
  employerName: '  Example Co  ',
  jobTitle: '  Help Desk Analyst  ',
  startingSalary: 52000,
  placedAt: PLACED_AT,
  programSlug: 'digital-literacy-empowerment-class',
  notes: '  Verified start  ',
  wageAtFollowUp: 54000,
  retentionStatus: '  employed  ',
  startDateVerified: true,
  fundingSource: '  WIOA  ',
  grantReportingNotes: '  Q1  ',
  retentionDecision: 'retained' as const,
};

describe('POST /api/admin/members/[id]/placed-outcome leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({
      id: MEMBER_ID,
      enrolledProgram: 'digital-literacy-empowerment-class',
    });
    h.findPrior.mockResolvedValue(null);
    h.upsert.mockResolvedValue(placementRow());
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post(validBody);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 403 before org resolution when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await post(validBody);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('currently looks up the member before parse when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: MEMBER_ID, deletedAt: null, organizationId: ORG_ID },
      select: { id: true, enrolledProgram: true },
    });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 400 without an upsert for a missing employer name', async () => {
    const res = await post({ jobTitle: 'Help Desk Analyst' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Required' });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 400 without an upsert for a fractional salary', async () => {
    const res = await post({ ...validBody, startingSalary: 10.5 });
    expect(res.status).toBe(400);
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 404 without an upsert for a foreign member', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await post(validBody, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID, deletedAt: null, organizationId: ORG_ID },
      select: { id: true, enrolledProgram: true },
    });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('upserts WIOA placement PII under the actor-org member and caller placedBy', async () => {
    const res = await post(validBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      placedOutcome: {
        id: 'placement-1',
        employerName: 'Example Co',
        jobTitle: 'Help Desk Analyst',
        startingSalary: 52000,
        placedAt: PLACED_AT,
        programSlug: 'digital-literacy-empowerment-class',
        notes: 'Verified start',
        wageAtFollowUp: 54000,
        retentionStatus: 'employed',
        startDateVerified: true,
        fundingSource: 'WIOA',
        grantReportingNotes: 'Q1',
        retentionDecision: 'retained',
      },
    });
    expect(h.upsert).toHaveBeenCalledTimes(1);
    const arg = h.upsert.mock.calls[0][0] as {
      where: { userId: string };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    expect(arg.where).toEqual({ userId: MEMBER_ID });
    expect(arg.create).toEqual(
      expect.objectContaining({
        userId: MEMBER_ID,
        employerName: 'Example Co',
        jobTitle: 'Help Desk Analyst',
        salaryOffered: 52000,
        placedAt: new Date(PLACED_AT),
        placedBy: ADMIN_ID,
        programSlug: 'digital-literacy-empowerment-class',
        notes: 'Verified start',
        wageAtFollowUp: 54000,
        retentionStatus: 'employed',
        startDateVerified: true,
        fundingSource: 'WIOA',
        grantReportingNotes: 'Q1',
        retentionDecision: 'retained',
        onboardingWindowEnd: new Date('2027-03-24T12:00:00.000Z'),
      }),
    );
    expect(arg.update).toEqual(
      expect.objectContaining({
        employerName: 'Example Co',
        salaryOffered: 52000,
        startDateVerified: true,
        fundingSource: 'WIOA',
        onboardingWindowEnd: new Date('2027-03-24T12:00:00.000Z'),
      }),
    );
    expect(arg.update).not.toHaveProperty('placedBy');
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ADMIN_ID,
        action: 'placement_create',
        targetType: 'placement_record',
        targetId: 'placement-1',
      }),
    );
  });

  it('defaults startDateVerified to false and blank notes to null', async () => {
    h.upsert.mockResolvedValue(placementRow({ startDateVerified: false, notes: null, salaryOffered: null }));
    const res = await post({
      employerName: 'Example Co',
      jobTitle: 'Help Desk Analyst',
      placedAt: PLACED_AT,
      notes: '   ',
    });
    expect(res.status).toBe(200);
    expect(h.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          notes: null,
          startDateVerified: false,
          salaryOffered: null,
          placedBy: ADMIN_ID,
        }),
        update: expect.objectContaining({
          notes: null,
          startDateVerified: false,
        }),
      }),
    );
  });

  it('uses the member enrolledProgram when programSlug is omitted', async () => {
    h.findFirst.mockResolvedValue({ id: MEMBER_ID, enrolledProgram: 'it-support-professional-certificate-ibm' });
    await post({
      employerName: 'Example Co',
      jobTitle: 'Help Desk Analyst',
      placedAt: PLACED_AT,
    });
    expect(h.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ programSlug: 'it-support-professional-certificate-ibm' }),
        update: expect.objectContaining({ programSlug: 'it-support-professional-certificate-ibm' }),
      }),
    );
  });

  it('returns 500 when the placement write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.upsert.mockRejectedValue(new Error('db down'));
    const res = await post(validBody);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
