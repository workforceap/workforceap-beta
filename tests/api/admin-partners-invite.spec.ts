// @vitest-environment node
/**
 * POST /api/admin/partners/[id]/invite leftover writes. Unsigned is 401
 * before SQL. Non-admin is 403 before org. The route currently looks up
 * the partner before parse (pinned). Invalid JSON currently returns
 * "Expected object, received null" (pinned). Foreign partner is 404
 * without Auth.
 * Success currently interpolates the Auth userId (pinned). Throw currently
 * 500 `{ error: 'Internal server error' }` without echoing upstream text.
 * Cross-tenant relink stays in admin-partner-invite-route.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  userFindFirst: vi.fn(),
  partnerUserFindFirst: vi.fn(),
  partnerUserCreate: vi.fn(),
  userCreate: vi.fn(),
  inviteUserByEmail: vi.fn(),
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

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: async (_orgId: string, fn: (db: { partner: { findFirst: typeof h.findFirst } }) => unknown) =>
    fn({ partner: { findFirst: h.findFirst } }),
}));

vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    auth: {
      admin: {
        inviteUserByEmail: h.inviteUserByEmail,
      },
    },
  }),
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: h.logAuditEvent }));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: vi.fn() }));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function'
        ? (arg as (tx: unknown) => unknown)(prisma)
        : Promise.all(arg as unknown[]);
    }),
    user: { findFirst: h.userFindFirst, create: h.userCreate },
    partnerUser: { findFirst: h.partnerUserFindFirst, create: h.partnerUserCreate },
  },
}));

const { POST } = await import('@/app/api/admin/partners/[id]/invite/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const USER_ID = '550e8400-e29b-41d4-a716-446655440002';
const PARTNER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440004';

function ctx(id = PARTNER_ID) {
  return { params: Promise.resolve({ id }) };
}

function post(body: unknown, id = PARTNER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/partners/${id}/invite`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    ctx(id),
  );
}

describe('POST /api/admin/partners/[id]/invite leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({
      id: PARTNER_ID,
      organizationId: ORG_ID,
      contactName: 'Partner Contact',
    });
    h.userFindFirst.mockResolvedValue(null);
    h.partnerUserFindFirst.mockResolvedValue(null);
    h.userCreate.mockResolvedValue({ id: USER_ID });
    h.partnerUserCreate.mockResolvedValue({ id: 'link-1' });
    h.inviteUserByEmail.mockResolvedValue({
      data: { user: { id: USER_ID } },
      error: null,
    });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ email: 'partner@example.test' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 403 before org when requireAdmin throws', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await post({ email: 'partner@example.test' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.inviteUserByEmail).not.toHaveBeenCalled();
  });

  it('currently looks up the partner before parse', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Expected object, received null' });
    expect(h.findFirst).toHaveBeenCalledWith({ where: { id: PARTNER_ID } });
    expect(h.inviteUserByEmail).not.toHaveBeenCalled();
  });

  it('returns 404 without Auth for a foreign partner', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await post({ email: 'partner@example.test' }, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Partner not found' });
    expect(h.findFirst).toHaveBeenCalledWith({ where: { id: FOREIGN_ID } });
    expect(h.inviteUserByEmail).not.toHaveBeenCalled();
  });

  it('invites the stored address and currently interpolates the Auth userId', async () => {
    const res = await post({ email: 'Partner@Example.TEST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, userId: USER_ID });
    expect(h.inviteUserByEmail).toHaveBeenCalledWith(
      'partner@example.test',
      expect.objectContaining({
        data: { full_name: 'Partner Contact' },
      }),
    );
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ADMIN_ID,
        action: 'admin_partner_user_invite',
        targetType: 'partner',
        targetId: PARTNER_ID,
        metadata: { email: 'partner@example.test', userId: USER_ID },
      }),
    );
  });

  it('returns 500 without upstream text when org lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getActorOrganizationId.mockRejectedValue(new Error('db.internal:5432'));
    const res = await post({ email: 'partner@example.test' });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Internal server error' });
    expect(text).not.toContain('db.internal');
    expect(h.inviteUserByEmail).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
