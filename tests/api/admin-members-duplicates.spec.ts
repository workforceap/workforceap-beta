// @vitest-environment node
/**
 * GET /api/admin/members/duplicates returns emails, phones, addresses and
 * LinkedIn for colliding accounts. Unsigned is 401. Non-admin is 403 before
 * SQL. Org admins filter by actor organizationId; super-admins currently
 * omit the org predicate (pinned) and still receive the PII payload.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  queryRaw: vi.fn(),
  findMany: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextResponse: MockNextResponse };
});

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  requireAdmin: h.requireAdmin,
  isSuperAdmin: h.isSuperAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    $queryRaw: h.queryRaw,
    user: { findMany: h.findMany },
  },
}));

const { GET } = await import('@/app/api/admin/members/duplicates/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const USER_A = '550e8400-e29b-41d4-a716-446655440003';
const USER_B = '550e8400-e29b-41d4-a716-446655440004';
const CREATED_AT = new Date('2026-01-01T00:00:00.000Z');
const UPDATED_AT = new Date('2026-02-01T00:00:00.000Z');

function request() {
  return new Request('http://localhost/api/admin/members/duplicates');
}

function rawSql(call: unknown[]): string {
  const strings = call[0] as TemplateStringsArray;
  const values = call.slice(1);
  return strings.reduce((acc, part, i) => {
    const value = values[i];
    let rendered = '';
    if (value !== undefined) {
      if (value && typeof value === 'object' && 'strings' in (value as { strings?: unknown })) {
        const sql = value as { strings: TemplateStringsArray; values?: unknown[] };
        rendered = rawSql([sql.strings, ...(sql.values ?? [])]);
      } else {
        rendered = String(value);
      }
    }
    return acc + part + rendered;
  }, '');
}

function duplicateMember(id: string) {
  return {
    id,
    fullName: 'Pat Rivera',
    email: 'Pat@Example.TEST',
    phone: '512-555-0100',
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    enrolledProgram: 'it-support',
    assessmentCompleted: true,
    memberProgramProgress: [],
    courseProgress: [],
    profile: {
      address: '100 Main St',
      city: 'Austin',
      state: 'TX',
      zip: '78701',
      profilePhone: '512-555-0199',
      profileLinkedin: 'https://linkedin.com/in/pat',
    },
    _count: {
      applications: 1,
      learningProgress: 0,
      userCertifications: 0,
      memberEvents: 2,
      weeklyRecaps: 0,
      counselorAssignments: 0,
      aiToolResults: 3,
      goals: 0,
      jobApplications: 0,
      messagesAuthored: 0,
      partnerReferrals: 0,
    },
  };
}

describe('GET /api/admin/members/duplicates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.queryRaw.mockResolvedValue([{ email: 'pat@example.test', ids: [USER_A, USER_B] }]);
    h.findMany.mockResolvedValue([duplicateMember(USER_A), duplicateMember(USER_B)]);
  });

  it('returns 401 before requireAdmin when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(request() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.queryRaw).not.toHaveBeenCalled();
  });

  it('returns 403 without SQL when requireAdmin throws', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await GET(request() as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.queryRaw).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('filters colliding emails by actor org and returns phone/address/LinkedIn', async () => {
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    expect(h.requireAdmin).toHaveBeenCalledWith(ADMIN_ID);
    expect(h.getActorOrganizationId).toHaveBeenCalledWith(ADMIN_ID);
    expect(rawSql(h.queryRaw.mock.calls[0])).toContain(`AND organization_id = ${ORG_ID}`);
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: [USER_A, USER_B] }, organizationId: ORG_ID },
        take: 100,
        select: expect.objectContaining({
          email: true,
          phone: true,
          profile: {
            select: {
              address: true,
              city: true,
              state: true,
              zip: true,
              profilePhone: true,
              profileLinkedin: true,
            },
          },
        }),
      }),
    );
    const body = await res.json();
    expect(body.totalGroups).toBe(1);
    expect(body.totalDuplicates).toBe(2);
    expect(body.groups[0].canonicalEmail).toBe('pat@example.test');
    expect(body.groups[0].members[0]).toMatchObject({
      email: 'Pat@Example.TEST',
      phone: '512-555-0100',
      profile: {
        address: '100 Main St',
        city: 'Austin',
        state: 'TX',
        zip: '78701',
        profilePhone: '512-555-0199',
        profileLinkedin: 'https://linkedin.com/in/pat',
      },
    });
  });

  it('currently omits the org predicate for super-admins (pinned)', async () => {
    h.isSuperAdmin.mockResolvedValue(true);
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(rawSql(h.queryRaw.mock.calls[0])).not.toMatch(/organization_id/);
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: [USER_A, USER_B] } },
      }),
    );
    expect(h.findMany.mock.calls[0][0].where).not.toHaveProperty('organizationId');
  });

  it('skips the member load when there are no colliding emails', async () => {
    h.queryRaw.mockResolvedValue([]);
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ groups: [], totalGroups: 0, totalDuplicates: 0 });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 500 when actor-org resolution throws', async () => {
    h.getActorOrganizationId.mockRejectedValue(new Error('org unavailable'));
    const res = await GET(request() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.queryRaw).not.toHaveBeenCalled();
  });
});
