// @vitest-environment node
/**
 * PATCH /api/admin/members/[id]/interview marks a tenant member interviewed
 * or clears the request. Unsigned is 401 before org resolution. The route
 * currently resolves the actor org before parse (pinned). Missing action
 * currently echoes the first Zod message (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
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

const { PATCH } = await import('@/app/api/admin/members/[id]/interview/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

function patch(body: unknown, id = MEMBER_ID) {
  return PATCH(
    new Request(`http://localhost/api/admin/members/${id}/interview`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ id }) },
  );
}

describe('PATCH /api/admin/members/[id]/interview leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ id: MEMBER_ID });
    h.update.mockResolvedValue({ id: MEMBER_ID });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before org resolution when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await patch({ action: 'mark_interviewed' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 403 before org resolution when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await patch({ action: 'mark_interviewed' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
  });

  it('currently resolves the actor org before parse when the body is invalid JSON', async () => {
    const res = await patch('not-json');
    expect(res.status).toBe(400);
    expect(h.getActorOrganizationId).toHaveBeenCalledWith(ADMIN_ID);
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('currently echoes the first Zod message when action is missing', async () => {
    const res = await patch({});
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/Required|Invalid/i);
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 404 without a write for a foreign member', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await patch({ action: 'mark_interviewed' }, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID, organizationId: ORG_ID },
      select: { id: true },
    });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('stamps interviewCompletedAt for mark_interviewed', async () => {
    const res = await patch({ action: 'mark_interviewed' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: MEMBER_ID },
      data: { interviewCompletedAt: expect.any(Date) },
    });
  });

  it('clears interviewRequestedAt for clear_request', async () => {
    const res = await patch({ action: 'clear_request' });
    expect(res.status).toBe(200);
    expect(h.update).toHaveBeenCalledWith({
      where: { id: MEMBER_ID },
      data: { interviewRequestedAt: null },
    });
  });

  it('returns 500 when the write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.update.mockRejectedValue(new Error('db down'));
    const res = await patch({ action: 'mark_interviewed' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
