// @vitest-environment node
/**
 * POST/DELETE /api/admin/members/[id]/workspace-email provisions or revokes
 * a mailbox for a tenant member. Unsigned is 401 before lookup. POST
 * currently looks up the member before parse and currently tolerates
 * invalid JSON as {} (pinned). Provider throw currently echoes the
 * message as 501 (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  getWorkspaceEmailProvider: vi.fn(),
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
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/workspace-email/provider', () => ({
  getWorkspaceEmailProvider: h.getWorkspaceEmailProvider,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
  auditRequestMeta: vi.fn(() => ({})),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    user: { findFirst: h.findFirst, update: h.update },
  },
}));

const { POST, DELETE } = await import('@/app/api/admin/members/[id]/workspace-email/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

const member = {
  id: MEMBER_ID,
  email: 'pat@example.test',
  fullName: 'Pat Member',
  workspaceEmail: null,
  workspaceEmailProvisioned: false,
};

function ctx(id = MEMBER_ID) {
  return { params: Promise.resolve({ id }) };
}

function post(body?: unknown, id = MEMBER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/members/${id}/workspace-email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body === undefined
        ? {}
        : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }) as never,
    ctx(id),
  );
}

function del(id = MEMBER_ID) {
  return DELETE(
    new Request(`http://localhost/api/admin/members/${id}/workspace-email`, {
      method: 'DELETE',
    }) as never,
    ctx(id),
  );
}

describe('POST /api/admin/members/[id]/workspace-email leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue(member);
    h.update.mockResolvedValue({ id: MEMBER_ID });
    h.getWorkspaceEmailProvider.mockReturnValue({
      id: 'test-provider',
      provision: vi.fn(async () => ({ success: true, workspaceEmail: 'pat@work.example.test' })),
      revoke: vi.fn(async () => ({ success: true })),
    });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({});
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 403 before lookup when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await post({});
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('currently looks up the member before parse and currently tolerates invalid JSON as {}', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(200);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: MEMBER_ID, deletedAt: null, organizationId: ORG_ID },
      select: {
        id: true,
        email: true,
        fullName: true,
        workspaceEmail: true,
        workspaceEmailProvisioned: true,
      },
    });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: MEMBER_ID },
      data: { workspaceEmail: 'pat@work.example.test', workspaceEmailProvisioned: true },
    });
  });

  it('returns 404 without a provider call for a foreign member', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await post({}, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.getWorkspaceEmailProvider).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('currently echoes the provider throw as 501', async () => {
    h.getWorkspaceEmailProvider.mockImplementation(() => {
      throw new Error('Mailbox creation is not connected');
    });
    const res = await post({});
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: 'Mailbox creation is not connected' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 502 without a User write when provision fails', async () => {
    h.getWorkspaceEmailProvider.mockReturnValue({
      id: 'test-provider',
      provision: vi.fn(async () => ({ success: false, error: 'quota' })),
      revoke: vi.fn(),
    });
    const res = await post({ requestedLocalPart: 'pat' });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'quota' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('writes workspaceEmail for the tenant member after a successful provision', async () => {
    const res = await post({ requestedLocalPart: 'pat' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      workspaceEmail: 'pat@work.example.test',
      provider: 'test-provider',
    });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: MEMBER_ID },
      data: { workspaceEmail: 'pat@work.example.test', workspaceEmailProvisioned: true },
    });
  });

  it('returns 500 when the User write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.update.mockRejectedValue(new Error('db down'));
    const res = await post({});
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});

describe('DELETE /api/admin/members/[id]/workspace-email leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({
      ...member,
      workspaceEmail: 'pat@work.example.test',
      workspaceEmailProvisioned: true,
    });
    h.update.mockResolvedValue({ id: MEMBER_ID });
    h.getWorkspaceEmailProvider.mockReturnValue({
      id: 'test-provider',
      provision: vi.fn(),
      revoke: vi.fn(async () => ({ success: true })),
    });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await del();
    expect(res.status).toBe(401);
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('clears workspaceEmail for the tenant member after a successful revoke', async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: MEMBER_ID, deletedAt: null, organizationId: ORG_ID },
      select: {
        id: true,
        email: true,
        fullName: true,
        workspaceEmail: true,
        workspaceEmailProvisioned: true,
      },
    });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: MEMBER_ID },
      data: { workspaceEmail: null, workspaceEmailProvisioned: false },
    });
  });

  it('returns 502 without a User write when revoke fails', async () => {
    h.getWorkspaceEmailProvider.mockReturnValue({
      id: 'test-provider',
      provision: vi.fn(),
      revoke: vi.fn(async () => ({ success: false, error: 'busy' })),
    });
    const res = await del();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'busy' });
    expect(h.update).not.toHaveBeenCalled();
  });
});
