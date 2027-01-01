// @vitest-environment node
/**
 * POST /api/admin/members/[id]/award-points writes a points ledger row
 * for a tenant member. Unsigned is 401 before SQL. Non-staff is 403
 * before org. The route currently looks up the member before parse
 * (pinned). Happy-path range/note tests stay in points-routes.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isCounselor: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  awardPoints: vi.fn(),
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
  isCounselor: h.isCounselor,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: { findFirst: h.findFirst },
  },
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: async (_orgId: string, fn: (db: { user: { findFirst: typeof h.findFirst } }) => unknown) =>
    fn({ user: { findFirst: h.findFirst } }),
}));

vi.mock('@/lib/member/points', () => ({ awardPoints: h.awardPoints }));
vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  auditRequestMeta: vi.fn(() => ({})),
  logAuditEvent: vi.fn(async () => undefined),
}));

const { POST } = await import('@/app/api/admin/members/[id]/award-points/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

function post(body: unknown, id = MEMBER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/members/${id}/award-points`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ id }) },
  );
}

describe('POST /api/admin/members/[id]/award-points leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.isCounselor.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ id: MEMBER_ID });
    h.awardPoints.mockResolvedValue({ awarded: true, points: 50, total: 250, level: 'builder' });
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ points: 50 });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.awardPoints).not.toHaveBeenCalled();
  });

  it('returns 403 before org resolution when the caller is not staff', async () => {
    h.isAdmin.mockResolvedValue(false);
    h.isCounselor.mockResolvedValue(false);
    const res = await post({ points: 50 });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.awardPoints).not.toHaveBeenCalled();
  });

  it('currently looks up the member before parse when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: MEMBER_ID },
      select: { id: true },
    });
    expect(h.awardPoints).not.toHaveBeenCalled();
  });

  it('returns 404 without an award for a foreign member', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await post({ points: 50 }, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID },
      select: { id: true },
    });
    expect(h.awardPoints).not.toHaveBeenCalled();
  });

  it('awards under the actor-org member and stamps caller awardedBy', async () => {
    const res = await post({ points: 50, note: '  Interview prep  ' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      awarded: true,
      points: 50,
      total: 250,
      level: 'builder',
    });
    expect(h.awardPoints).toHaveBeenCalledWith(
      MEMBER_ID,
      'counselor_bonus',
      expect.stringMatching(/^bonus-\d+$/),
      50,
      { note: 'Interview prep', awardedBy: ADMIN_ID },
    );
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ADMIN_ID,
        action: 'member_points_award',
        targetType: 'user',
        targetId: MEMBER_ID,
        metadata: { points: 50, note: 'Interview prep' },
      }),
    );
  });

  it('rounds a fractional amount and treats a blank note as omitted', async () => {
    await post({ points: 1.4, note: '   ' });
    expect(h.awardPoints).toHaveBeenCalledWith(
      MEMBER_ID,
      'counselor_bonus',
      expect.stringMatching(/^bonus-\d+$/),
      1,
      { note: undefined, awardedBy: ADMIN_ID },
    );
  });

  it('returns 500 when the points write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.awardPoints.mockRejectedValue(new Error('db down'));
    const res = await post({ points: 50 });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
