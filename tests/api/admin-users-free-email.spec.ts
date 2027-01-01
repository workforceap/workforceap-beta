// @vitest-environment node
/**
 * POST /api/admin/users/[id]/free-email rewrites a soft-deleted sign-in
 * address so it can be reused. Unsigned is 401 before SQL. Non-admin is
 * 403 before org. Auth-before-write races stay in admin-user-lifecycle.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  updateMany: vi.fn(),
  disableAuth: vi.fn(),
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

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: async (_orgId: string, fn: (db: { user: { findFirst: typeof h.findFirst; updateMany: typeof h.updateMany } }) => unknown) =>
    fn({ user: { findFirst: h.findFirst, updateMany: h.updateMany } }),
}));

vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({ syntheticProvider: true }),
}));

vi.mock('@/lib/admin/authUserLifecycle', () => ({
  disableAuthUserForSoftDelete: h.disableAuth,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  auditRequestMeta: vi.fn(() => ({})),
  logAuditEvent: vi.fn(async () => undefined),
}));

const { POST } = await import('@/app/api/admin/users/[id]/free-email/route');
const { buildDeletedEmail } = await import('@/lib/member/deletedEmail');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const USER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';
const deletedAt = new Date('2026-09-08T10:00:00.000Z');

function post(id = USER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/users/${id}/free-email`, { method: 'POST' }) as never,
    { params: Promise.resolve({ id }) },
  );
}

describe('POST /api/admin/users/[id]/free-email leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'));
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({
      id: USER_ID,
      email: 'member@example.test',
      deletedAt,
      profile: { role: 'member' },
      userRoles: [],
    });
    h.updateMany.mockResolvedValue({ count: 1 });
    h.disableAuth.mockResolvedValue({ ok: true });
    h.auditLog.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.disableAuth).not.toHaveBeenCalled();
  });

  it('returns 403 before org resolution when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await post();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.disableAuth).not.toHaveBeenCalled();
  });

  it('returns 404 without Auth or a write for a foreign user', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await post(FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'User not found' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID },
      select: {
        id: true,
        email: true,
        deletedAt: true,
        profile: { select: { role: true } },
        userRoles: { select: { role: { select: { name: true } } } },
      },
    });
    expect(h.disableAuth).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it('returns 400 without Auth when the user is not soft-deleted', async () => {
    h.findFirst.mockResolvedValue({
      id: USER_ID,
      email: 'member@example.test',
      deletedAt: null,
      profile: { role: 'member' },
      userRoles: [],
    });
    const res = await post();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'User is not soft-deleted; cannot free email.' });
    expect(h.disableAuth).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it('disables Auth then writes the sentinel email under the actor org', async () => {
    const res = await post();
    const newEmail = buildDeletedEmail(USER_ID, Date.now(), 'member@example.test');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      alreadyFreed: false,
      originalEmail: 'member@example.test',
      currentEmail: newEmail,
    });
    expect(h.disableAuth).toHaveBeenCalledWith(expect.anything(), USER_ID, 'member@example.test');
    expect(h.updateMany).toHaveBeenCalledWith({
      where: { id: USER_ID, email: 'member@example.test', deletedAt },
      data: { email: newEmail },
    });
  });

  it('returns 500 when the lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findFirst.mockRejectedValue(new Error('db down'));
    const res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
