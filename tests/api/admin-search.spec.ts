// @vitest-environment node
/**
 * GET /api/admin/search is a staff PII directory. Unsigned is 401.
 * Non-admins 403 before any findMany. q shorter than 2 returns empty
 * without SQL. Org-admins scope every candidate pool; super-admins
 * currently omit organizationId (pinned). Limit clamps at 20.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  org: vi.fn(),
  userFindMany: vi.fn(),
  employerFindMany: vi.fn(),
  partnerFindMany: vi.fn(),
  jobFindMany: vi.fn(),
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
  isSuperAdmin: h.isSuperAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.org,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: { findMany: h.userFindMany },
    employer: { findMany: h.employerFindMany },
    partner: { findMany: h.partnerFindMany },
    job: { findMany: h.jobFindMany },
  },
}));

const { GET } = await import('@/app/api/admin/search/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440010';

function request(q?: string, limit?: string) {
  const url = new URL('http://localhost/api/admin/search');
  if (q !== undefined) url.searchParams.set('q', q);
  if (limit !== undefined) url.searchParams.set('limit', limit);
  return new NextRequest(url);
}

describe('GET /api/admin/search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.isSuperAdmin.mockResolvedValue(false);
    h.org.mockResolvedValue(ORG_ID);
    h.userFindMany.mockResolvedValue([]);
    h.employerFindMany.mockResolvedValue([]);
    h.partnerFindMany.mockResolvedValue([]);
    h.jobFindMany.mockResolvedValue([]);
  });

  it('returns 401 before admin check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(request('pat'));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.userFindMany).not.toHaveBeenCalled();
  });

  it('returns 403 before search when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await GET(request('pat'));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.isSuperAdmin).not.toHaveBeenCalled();
    expect(h.userFindMany).not.toHaveBeenCalled();
  });

  it('returns empty results without SQL when q is shorter than 2', async () => {
    const res = await GET(request('p'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [] });
    expect(h.userFindMany).not.toHaveBeenCalled();
    expect(h.org).not.toHaveBeenCalled();
  });

  it('scopes every candidate pool to the actor org for a non-super-admin', async () => {
    const res = await GET(request('pat'));
    expect(res.status).toBe(200);
    expect(h.userFindMany).toHaveBeenCalled();
    for (const [args] of h.userFindMany.mock.calls) {
      expect(args.where).toEqual(expect.objectContaining({ organizationId: ORG_ID, deletedAt: null }));
    }
    for (const [args] of h.employerFindMany.mock.calls) {
      expect(args.where).toEqual(expect.objectContaining({ organizationId: ORG_ID }));
    }
    for (const [args] of h.partnerFindMany.mock.calls) {
      expect(args.where).toEqual(expect.objectContaining({ organizationId: ORG_ID, active: true }));
    }
    for (const [args] of h.jobFindMany.mock.calls) {
      expect(args.where).toEqual(
        expect.objectContaining({
          organizationId: ORG_ID,
          status: 'live',
          employer: { organizationId: ORG_ID },
        }),
      );
    }
  });

  it('currently omits organizationId for a super-admin (pinned)', async () => {
    h.isSuperAdmin.mockResolvedValue(true);
    const res = await GET(request('pat'));
    expect(res.status).toBe(200);
    expect(h.org).not.toHaveBeenCalled();
    for (const [args] of h.userFindMany.mock.calls) {
      expect(args.where).not.toHaveProperty('organizationId');
      expect(args.where.deletedAt).toBeNull();
    }
  });

  it('clamps limit to 20 and uses a 60-row candidate pool', async () => {
    const res = await GET(request('pat', '500'));
    expect(res.status).toBe(200);
    expect(h.userFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 60 }));
    expect(h.userFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 20 }));
  });

  it('treats a non-numeric limit as 8 (pinned)', async () => {
    const res = await GET(request('pat', 'abc'));
    expect(res.status).toBe(200);
    expect(h.userFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 24 }));
    expect(h.userFindMany).toHaveBeenCalledWith(expect.objectContaining({ take: 8 }));
  });

  it('returns member email PII in the ranked payload', async () => {
    h.userFindMany.mockResolvedValue([
      {
        id: MEMBER_ID,
        fullName: 'Pat Rivera',
        email: 'pat@example.test',
        enrolledProgram: 'cyber',
        profile: { role: 'member' },
        userRoles: [],
      },
    ]);
    const res = await GET(request('pat'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const body = await res.json();
    expect(body.results).toEqual([
      expect.objectContaining({
        id: MEMBER_ID,
        type: 'member',
        label: 'Pat Rivera',
        sublabel: 'pat@example.test · cyber',
        href: `/admin/members/${MEMBER_ID}`,
      }),
    ]);
  });

  it('returns 403 without SQL when the actor org lookup fails', async () => {
    h.org.mockRejectedValue(new Error('org down'));
    const res = await GET(request('pat'));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Organization access unavailable' });
    expect(h.userFindMany).not.toHaveBeenCalled();
  });

  it('returns 500 Search unavailable when a candidate read throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.userFindMany.mockRejectedValue(new Error('db down'));
    const res = await GET(request('pat'));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Search unavailable' });
    spy.mockRestore();
  });
});
