// @vitest-environment node
/**
 * GET /api/admin/outcomes/pdf is a funder-facing member-only export.
 * Unsigned is 401. Non-admin is 403 before org lookup. Missing org is 400
 * without SQL. Placement and member reads use actor organizationId plus
 * MEMBER_ONLY_WHERE. avgSalary is null when no salaries exist.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  placementFindMany: vi.fn(),
  userFindMany: vi.fn(),
  profileGroupBy: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextRequest extends Request {
    get nextUrl() {
      return new URL(this.url);
    }
  }
  return {
    NextRequest: MockNextRequest,
    NextResponse: {
      json: (body: unknown, init?: ResponseInit) =>
        new Response(JSON.stringify(body), {
          ...init,
          headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
        }),
    },
  };
});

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
    placementRecord: { findMany: h.placementFindMany },
    user: { findMany: h.userFindMany },
    profile: { groupBy: h.profileGroupBy },
  },
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
  auditRequestMeta: vi.fn(() => ({})),
}));

const { GET } = await import('@/app/api/admin/outcomes/pdf/route');
const { MEMBER_ONLY_WHERE } = await import('@/lib/admin/memberOnlyWhere');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';

function getRequest() {
  return new Request('http://localhost/api/admin/outcomes/pdf');
}

describe('GET /api/admin/outcomes/pdf', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Year-to-date counts depend on the clock. The fixtures are placements in 2026.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-15T12:00:00.000Z') });
    h.getUser.mockResolvedValue({ id: ADMIN_ID, email: 'admin@example.test' });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.placementFindMany.mockResolvedValue([
      {
        salaryOffered: 50000,
        userId: MEMBER_ID,
        programSlug: 'it-support',
        startDate: new Date('2026-02-01T00:00:00.000Z'),
      },
    ]);
    h.userFindMany.mockResolvedValue([
      {
        id: MEMBER_ID,
        enrolledProgram: 'it-support',
        enrolledAt: new Date('2026-01-15T00:00:00.000Z'),
        placementRecord: { salaryOffered: 50000, startDate: new Date('2026-02-01T00:00:00.000Z') },
      },
      { id: '550e8400-e29b-41d4-a716-446655440004', enrolledProgram: null, enrolledAt: null, placementRecord: null },
    ]);
    h.profileGroupBy.mockResolvedValue([{ veteranStatus: 'veteran', _count: { _all: 1 } }]);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns 401 before isAdmin when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.placementFindMany).not.toHaveBeenCalled();
  });

  it('returns 403 before org lookup when the caller is not admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.placementFindMany).not.toHaveBeenCalled();
  });

  it('returns 400 without SQL when the actor has no organization', async () => {
    h.getActorOrganizationId.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Organization not found' });
    expect(h.placementFindMany).not.toHaveBeenCalled();
    expect(h.userFindMany).not.toHaveBeenCalled();
  });

  it('scopes placement and member reads to actor org + MEMBER_ONLY_WHERE', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.report.organization).toBe(ORG_ID);
    expect(body.report.summary).toEqual({
      totalMembers: 2,
      enrolledMembers: 1,
      placedMembers: 1,
      placementRate: 100,
      avgSalary: 50000,
      medianSalary: 50000,
      ytdPlacedMembers: 1,
      ytdPlacementRate: 100,
    });
    expect(body.report.programOutcomes).toEqual([
      { slug: 'it-support', title: 'it-support', enrolled: 1, placed: 1, placementRate: 100 },
    ]);
    expect(h.placementFindMany).toHaveBeenCalledWith({
      where: { user: { organizationId: ORG_ID, ...MEMBER_ONLY_WHERE } },
      select: { salaryOffered: true, userId: true, programSlug: true, startDate: true },
    });
    expect(h.userFindMany).toHaveBeenCalledWith({
      where: { organizationId: ORG_ID, deletedAt: null, ...MEMBER_ONLY_WHERE },
      select: {
        id: true,
        enrolledProgram: true,
        enrolledAt: true,
        placementRecord: { select: { salaryOffered: true, startDate: true } },
      },
    });
    expect(h.profileGroupBy.mock.calls[0][0].where.user).toEqual(
      expect.objectContaining({ organizationId: ORG_ID, deletedAt: null }),
    );
  });

  it('returns null avgSalary when no placement carries a salary', async () => {
    h.placementFindMany.mockResolvedValue([
      { salaryOffered: null, userId: MEMBER_ID, programSlug: 'it-support', startDate: null },
    ]);
    h.userFindMany.mockResolvedValue([
      { id: MEMBER_ID, enrolledProgram: 'it-support', enrolledAt: null, placementRecord: null },
    ]);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    const { summary } = (await res.json()).report;
    expect(summary.avgSalary).toBeNull();
    expect(summary.medianSalary).toBeNull();
    expect(summary.placedMembers).toBe(0);
    expect(summary.placementRate).toBe(0);
  });

  it('returns 500 when the placement read throws', async () => {
    h.placementFindMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
