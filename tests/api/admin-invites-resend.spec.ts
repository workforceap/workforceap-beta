// @vitest-environment node
/**
 * POST /api/admin/invites/[id]/resend rotates a pending invite token and
 * emails the stored address. Unsigned is 401 before the rate limit.
 * Non-admin is 403 before lookup. The write currently updates by id only
 * after an org-scoped find (pinned). 401/403/404 stays in
 * staff-mutation-authz-matrix.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  checkAdminInviteRateLimit: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  sendInvitationEmail: vi.fn(),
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

vi.mock('@/lib/rate-limit', () => ({
  checkAdminInviteRateLimit: h.checkAdminInviteRateLimit,
}));

vi.mock('@/lib/email', () => ({
  sendInvitationEmail: h.sendInvitationEmail,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({ invitation: { findFirst: h.findFirst, update: h.update } }),
    ),
  },
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  auditRequestMeta: vi.fn(() => ({})),
  logAuditEvent: h.logAuditEvent,
}));

const { POST } = await import('@/app/api/admin/invites/[id]/resend/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const INVITE_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';
const OLD_TOKEN = 'old-token-value';
const OLD_EXPIRES = new Date('2026-12-20T00:00:00.000Z');

function invitation(overrides: Record<string, unknown> = {}) {
  return {
    id: INVITE_ID,
    status: 'pending',
    email: 'invitee@example.test',
    role: 'counselor',
    token: OLD_TOKEN,
    personalMessage: 'Please join',
    expiresAt: OLD_EXPIRES,
    invitedBy: { fullName: 'Ada Admin' },
    ...overrides,
  };
}

function post(id = INVITE_ID) {
  return POST(
    new Request(`http://localhost/api/admin/invites/${id}/resend`, { method: 'POST' }) as never,
    { params: Promise.resolve({ id }) },
  );
}

describe('POST /api/admin/invites/[id]/resend leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.checkAdminInviteRateLimit.mockResolvedValue({ success: true });
    h.findFirst.mockResolvedValue(invitation());
    h.update.mockResolvedValue({});
    h.sendInvitationEmail.mockResolvedValue({ ok: true });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before the rate limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.checkAdminInviteRateLimit).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 403 before the rate limit when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await post();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.checkAdminInviteRateLimit).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('currently rate-limits before looking up the invitation', async () => {
    h.checkAdminInviteRateLimit.mockResolvedValue({ success: false });
    const res = await post(FOREIGN_ID);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: 'Rate limit exceeded. Max 10 invites per hour. Try again later.',
    });
    expect(h.checkAdminInviteRateLimit).toHaveBeenCalledWith(ADMIN_ID);
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 404 without a token rotation for a foreign invitation', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await post(FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Invitation not found' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID, invitedBy: { organizationId: ORG_ID } },
      include: { invitedBy: { select: { fullName: true } } },
    });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.sendInvitationEmail).not.toHaveBeenCalled();
  });

  it('returns 400 without a write when the invitation is not pending', async () => {
    h.findFirst.mockResolvedValue(invitation({ status: 'accepted' }));
    const res = await post();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Only pending invitations can be resent.' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 without a write when the invitation has expired', async () => {
    h.findFirst.mockResolvedValue(invitation({ expiresAt: new Date('2020-01-01T00:00:00.000Z') }));
    const res = await post();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Invitation has expired. Create a new invite instead.',
    });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('currently updates the invitation by id only, then emails the stored address', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, message: 'Invitation resent.', emailSent: true });
    expect(h.update).toHaveBeenCalledTimes(1);
    const arg = h.update.mock.calls[0][0] as {
      where: { id: string };
      data: { token: string; expiresAt: Date };
    };
    expect(arg.where).toEqual({ id: INVITE_ID });
    expect(arg.data.token).toMatch(/^[0-9a-f]{64}$/u);
    expect(arg.data.token).not.toBe(OLD_TOKEN);
    expect(h.sendInvitationEmail).toHaveBeenCalledWith({
      to: 'invitee@example.test',
      inviterName: 'Ada Admin',
      role: 'Counselor',
      personalMessage: 'Please join',
      inviteUrl: `https://www.workforceap.org/invite?token=${arg.data.token}`,
      orgId: ORG_ID,
    });
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ADMIN_ID,
        action: 'invitation_resend',
        targetId: INVITE_ID,
        metadata: expect.objectContaining({ orgId: ORG_ID, email: 'invitee@example.test' }),
      }),
    );
  });

  it('reverts the previous token when the email send fails', async () => {
    h.sendInvitationEmail.mockResolvedValue({ ok: false, error: 'provider down' });
    const res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Failed to send email. The previous invitation link is still valid — try again.',
      emailSent: false,
    });
    expect(h.update).toHaveBeenNthCalledWith(2, {
      where: { id: INVITE_ID },
      data: { token: OLD_TOKEN, expiresAt: OLD_EXPIRES },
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
