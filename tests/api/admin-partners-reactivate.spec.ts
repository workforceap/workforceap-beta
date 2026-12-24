// @vitest-environment node
/**
 * POST /api/admin/partners/[id]/reactivate flips Partner.active through
 * withTenantScope. Unsigned is 401 before org. Non-admin is 403 before
 * org. Already-active is 400 without a write. 401/403/404 stays in
 * staff-mutation-authz-matrix.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  scopedOrg: vi.fn(),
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
  isSuperAdmin: h.isSuperAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn(async (orgId: string, fn: (db: unknown) => unknown) => {
    h.scopedOrg(orgId);
    return fn({
      partner: { findFirst: h.findFirst, update: h.update },
    });
  }),
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  auditRequestMeta: vi.fn(() => ({})),
  logAuditEvent: h.logAuditEvent,
}));

const { POST } = await import('@/app/api/admin/partners/[id]/reactivate/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const PARTNER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

function post(id = PARTNER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/partners/${id}/reactivate`, { method: 'POST' }) as never,
    { params: Promise.resolve({ id }) },
  );
}

describe('POST /api/admin/partners/[id]/reactivate leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ id: PARTNER_ID, active: false });
    h.update.mockResolvedValue({ id: PARTNER_ID, active: true });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before org resolution when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 403 before org resolution when requireAdmin throws', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await post();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 404 without a write for a foreign partner', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await post(FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Partner not found' });
    expect(h.scopedOrg).toHaveBeenCalledWith(ORG_ID);
    expect(h.findFirst).toHaveBeenCalledWith({ where: { id: FOREIGN_ID } });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 without a write when the partner is already active', async () => {
    h.findFirst.mockResolvedValue({ id: PARTNER_ID, active: true });
    const res = await post();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Partner is already active' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('reactivates through the actor org', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, active: true });
    expect(h.scopedOrg).toHaveBeenCalledWith(ORG_ID);
    expect(h.update).toHaveBeenCalledWith({
      where: { id: PARTNER_ID },
      data: { active: true },
    });
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ADMIN_ID,
        action: 'partner_reactivate',
        targetId: PARTNER_ID,
        metadata: { orgId: ORG_ID },
      }),
    );
  });

  it('returns 500 when the write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.update.mockRejectedValue(new Error('db down'));
    const res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
