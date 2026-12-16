// @vitest-environment node
/**
 * PATCH /api/admin/employers/[id]/tier writes Employer.tier through
 * withTenantScope. Unsigned is 401 before parse. Non-admin is 403 before
 * parse. Invalid JSON currently becomes null and "Invalid tier" (pinned).
 * 401/403/404 stays in staff-mutation-authz-matrix.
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
      employer: { findFirst: h.findFirst, update: h.update },
    });
  }),
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  auditRequestMeta: vi.fn(() => ({})),
  logAuditEvent: h.logAuditEvent,
}));

const { PATCH } = await import('@/app/api/admin/employers/[id]/tier/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const EMPLOYER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

function patch(body: unknown, id = EMPLOYER_ID) {
  return PATCH(
    new Request(`http://localhost/api/admin/employers/${id}/tier`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ id }) },
  );
}

describe('PATCH /api/admin/employers/[id]/tier leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ id: EMPLOYER_ID, tier: 'basic' });
    h.update.mockResolvedValue({ id: EMPLOYER_ID, tier: 'partner' });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await patch({ tier: 'partner' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when requireAdmin throws', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await patch({ tier: 'partner' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('currently treats invalid JSON as null and returns Invalid tier before org', async () => {
    const res = await patch('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid tier' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 without a write for an unknown tier', async () => {
    const res = await patch({ tier: 'enterprise' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid tier' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 404 without a write for a foreign employer', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await patch({ tier: 'partner' }, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Employer not found' });
    expect(h.scopedOrg).toHaveBeenCalledWith(ORG_ID);
    expect(h.findFirst).toHaveBeenCalledWith({ where: { id: FOREIGN_ID } });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('writes partner tier through the actor org and audits the change', async () => {
    const res = await patch({ tier: 'partner' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: EMPLOYER_ID, tier: 'partner' });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: EMPLOYER_ID },
      data: { tier: 'partner' },
    });
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ADMIN_ID,
        action: 'employer_tier_change',
        targetId: EMPLOYER_ID,
        metadata: { orgId: ORG_ID, previousTier: 'basic', nextTier: 'partner' },
      }),
    );
  });

  it('does not audit when the stored tier is unchanged', async () => {
    h.findFirst.mockResolvedValue({ id: EMPLOYER_ID, tier: 'partner' });
    h.update.mockResolvedValue({ id: EMPLOYER_ID, tier: 'partner' });
    const res = await patch({ tier: 'partner' });
    expect(res.status).toBe(200);
    expect(h.update).toHaveBeenCalled();
    expect(h.auditLog).not.toHaveBeenCalled();
  });

  it('returns 500 when the write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.update.mockRejectedValue(new Error('db down'));
    const res = await patch({ tier: 'partner' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
