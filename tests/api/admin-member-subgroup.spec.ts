// @vitest-environment node
/**
 * POST/DELETE /api/admin/members/[id]/subgroup assigns a member to a
 * chapter. Unsigned is 401 before SQL. Non-admin is 403 before org.
 * POST currently looks up the member before parse (pinned). DELETE
 * binds deleteMany to the actor org on both member and subgroup leader.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findMember: vi.fn(),
  findSubgroup: vi.fn(),
  findExisting: vi.fn(),
  create: vi.fn(),
  deleteMany: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  requireAdmin: h.requireAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({
        user: { findFirst: h.findMember },
        subgroup: { findFirst: h.findSubgroup },
        memberSubgroup: {
          findUnique: h.findExisting,
          create: h.create,
          deleteMany: h.deleteMany,
        },
      }),
    ),
  },
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: h.logAuditEvent }));

const { POST, DELETE } = await import('@/app/api/admin/members/[id]/subgroup/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const SUBGROUP_ID = '11111111-1111-4111-8111-111111111111';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';
const FOREIGN_SUBGROUP = '22222222-2222-4222-8222-222222222222';

function post(body: unknown, id = MEMBER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/members/${id}/subgroup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ id }) },
  );
}

function del(id = MEMBER_ID, subgroup: string | null = SUBGROUP_ID) {
  const query = subgroup === null ? '' : `?subgroup=${subgroup}`;
  return DELETE(
    new NextRequest(`http://localhost/api/admin/members/${id}/subgroup${query}`, {
      method: 'DELETE',
    }) as never,
    { params: Promise.resolve({ id }) },
  );
}

describe('POST/DELETE /api/admin/members/[id]/subgroup leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findMember.mockResolvedValue({ id: MEMBER_ID, deletedAt: null });
    h.findSubgroup.mockResolvedValue({ id: SUBGROUP_ID });
    h.findExisting.mockResolvedValue(null);
    h.create.mockResolvedValue({ id: 'ms-1' });
    h.deleteMany.mockResolvedValue({ count: 1 });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ subgroupId: SUBGROUP_ID });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 403 before org resolution when requireAdmin throws', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await post({ subgroupId: SUBGROUP_ID });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('currently looks up the member before parse when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Expected object, received null' });
    expect(h.findMember).toHaveBeenCalledWith({
      where: { id: MEMBER_ID, organizationId: ORG_ID },
      select: { id: true, deletedAt: true },
    });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 400 without a write for a non-UUID subgroupId', async () => {
    const res = await post({ subgroupId: 'not-a-uuid' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid uuid' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 404 without a write for a foreign member', async () => {
    h.findMember.mockResolvedValue(null);
    const res = await post({ subgroupId: SUBGROUP_ID }, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 404 without a write for a foreign subgroup', async () => {
    h.findSubgroup.mockResolvedValue(null);
    const res = await post({ subgroupId: FOREIGN_SUBGROUP });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Subgroup not found' });
    expect(h.findSubgroup).toHaveBeenCalledWith({
      where: { id: FOREIGN_SUBGROUP, leader: { organizationId: ORG_ID } },
      select: { id: true },
    });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 400 without a write when the member is already in the subgroup', async () => {
    h.findExisting.mockResolvedValue({ memberId: MEMBER_ID, subgroupId: SUBGROUP_ID });
    const res = await post({ subgroupId: SUBGROUP_ID });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Member is already in this subgroup' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('creates the membership with caller assignedBy and manual_admin', async () => {
    const res = await post({ subgroupId: SUBGROUP_ID });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.create).toHaveBeenCalledWith({
      data: {
        memberId: MEMBER_ID,
        subgroupId: SUBGROUP_ID,
        assignedBy: ADMIN_ID,
        assignmentType: 'manual_admin',
      },
    });
  });

  it('returns 400 without a lookup when DELETE omits the subgroup query', async () => {
    const res = await del(MEMBER_ID, null);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'subgroup query param required' });
    expect(h.findMember).not.toHaveBeenCalled();
    expect(h.deleteMany).not.toHaveBeenCalled();
  });

  it('binds DELETE to the actor org on member and subgroup leader', async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.deleteMany).toHaveBeenCalledWith({
      where: {
        memberId: MEMBER_ID,
        subgroupId: SUBGROUP_ID,
        member: { organizationId: ORG_ID },
        subgroup: { leader: { organizationId: ORG_ID } },
      },
    });
  });

  it('returns 404 without claiming success when DELETE matches no row', async () => {
    h.deleteMany.mockResolvedValue({ count: 0 });
    const res = await del();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not in this subgroup' });
  });

  it('returns 500 when the membership write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.create.mockRejectedValue(new Error('db down'));
    const res = await post({ subgroupId: SUBGROUP_ID });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
