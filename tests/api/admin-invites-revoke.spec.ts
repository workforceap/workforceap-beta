// @vitest-environment node
/**
 * PATCH /api/admin/invites/[id]/revoke marks a pending invitation revoked
 * through an org-bound updateMany. Unsigned is 401 before org. Non-admin
 * is 403 before org. 401/403/404 stays in staff-mutation-authz-matrix.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  updateMany: vi.fn(),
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
  isAdmin: h.isAdmin,
  isSuperAdmin: h.isSuperAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({ invitation: { findFirst: h.findFirst, updateMany: h.updateMany } }),
    ),
  },
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  auditRequestMeta: vi.fn(() => ({})),
  logAuditEvent: h.logAuditEvent,
}));

const { PATCH } = await import('@/app/api/admin/invites/[id]/revoke/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const INVITE_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

function invitation(overrides: Record<string, unknown> = {}) {
  return {
    id: INVITE_ID,
    status: 'pending',
    ...overrides,
  };
}

function patch(id = INVITE_ID) {
  return PATCH(
    new Request(`http://localhost/api/admin/invites/${id}/revoke`, { method: 'PATCH' }) as never,
    { params: Promise.resolve({ id }) },
  );
}

describe('PATCH /api/admin/invites/[id]/revoke leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue(invitation());
    h.updateMany.mockResolvedValue({ count: 1 });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before org resolution when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await patch();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it('returns 403 before org resolution when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await patch();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it('returns 404 without a write for a foreign invitation', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await patch(FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Invitation not found' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID, invitedBy: { organizationId: ORG_ID } },
    });
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it('returns 400 without a write when the invitation is not pending', async () => {
    h.findFirst.mockResolvedValue(invitation({ status: 'accepted' }));
    const res = await patch();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only pending invitations can be revoked.' });
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it('revokes through updateMany bound to the actor org', async () => {
    const res = await patch();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, message: 'Invitation revoked.' });
    expect(h.updateMany).toHaveBeenCalledWith({
      where: { id: INVITE_ID, invitedBy: { organizationId: ORG_ID } },
      data: { status: 'revoked' },
    });
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ADMIN_ID,
        action: 'invitation_revoke',
        targetId: INVITE_ID,
        metadata: { orgId: ORG_ID },
      }),
    );
  });

  it('returns 500 when the write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.updateMany.mockRejectedValue(new Error('db down'));
    const res = await patch();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
