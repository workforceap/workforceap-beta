// @vitest-environment node
/**
 * POST /api/admin/members/[id]/reset-password emails a stored member
 * address. Unsigned is 401 before SQL. Non-super-admin currently
 * "Forbidden — super admin only" before org (pinned). Foreign 404
 * without Auth. Success currently interpolates the stored email
 * (pinned). Provider failure currently 500 without echoing Auth text.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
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
  isSuperAdmin: h.isSuperAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: async (_orgId: string, fn: (db: { user: { findFirst: typeof h.findFirst } }) => unknown) =>
    fn({ user: { findFirst: h.findFirst } }),
}));

vi.mock('@/lib/auth/passwordReset', () => ({
  sendPasswordResetEmail: h.sendPasswordResetEmail,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
  auditRequestMeta: vi.fn(() => ({})),
}));

const { POST } = await import('@/app/api/admin/members/[id]/reset-password/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';
const MEMBER_EMAIL = 'maya@example.com';

function ctx(id = MEMBER_ID) {
  return { params: Promise.resolve({ id }) };
}

function post(id = MEMBER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/members/${id}/reset-password`, {
      method: 'POST',
    }) as never,
    ctx(id),
  );
}

describe('POST /api/admin/members/[id]/reset-password leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isSuperAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ email: MEMBER_EMAIL, fullName: 'Maya Lin' });
    h.sendPasswordResetEmail.mockResolvedValue({ error: null });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isSuperAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.sendPasswordResetEmail).not.toHaveBeenCalled();
  });

  it('currently returns "Forbidden — super admin only" before org', async () => {
    h.isSuperAdmin.mockResolvedValue(false);
    const res = await post();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden — super admin only' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.sendPasswordResetEmail).not.toHaveBeenCalled();
  });

  it('returns 404 without Auth for a foreign member', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await post(FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID },
      select: { email: true, fullName: true },
    });
    expect(h.sendPasswordResetEmail).not.toHaveBeenCalled();
  });

  it('emails the stored actor-org address and currently interpolates it in the success message', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      message: `Password reset email sent to ${MEMBER_EMAIL}`,
    });
    expect(h.sendPasswordResetEmail).toHaveBeenCalledWith(MEMBER_EMAIL, '/reset-password', { orgId: ORG_ID });
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ADMIN_ID,
        action: 'admin_member_reset_password',
        targetType: 'User',
        targetId: MEMBER_ID,
        metadata: { orgId: ORG_ID },
      }),
    );
  });

  it('returns 500 without echoing the Auth provider error when send fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.sendPasswordResetEmail.mockResolvedValue({ error: new Error('supabase secret') });
    const res = await post();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: 'Unable to send the password reset email. Please try again in a few minutes.',
    });
    expect(text).not.toContain('supabase secret');
    spy.mockRestore();
  });

  it('returns 500 when the member lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findFirst.mockRejectedValue(new Error('db down'));
    const res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.sendPasswordResetEmail).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
