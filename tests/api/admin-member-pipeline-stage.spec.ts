// @vitest-environment node
/**
 * PATCH /api/admin/members/[id]/pipeline-stage writes pipelineBoardStage
 * through withTenantScope. Unsigned is 401 before parse. Invalid JSON
 * currently parses as {} and returns "Invalid body" (pinned). Inner throw
 * currently "Failed to update pipeline stage" (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  updateMany: vi.fn(),
  scopedOrg: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
  captureApiError: vi.fn(),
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
  withTenantScope: vi.fn(async (orgId: string, fn: (db: unknown) => unknown) => {
    h.scopedOrg(orgId);
    return fn({
      user: { findFirst: h.findFirst, updateMany: h.updateMany },
    });
  }),
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
  auditRequestMeta: vi.fn(() => ({})),
}));

const { PATCH } = await import('@/app/api/admin/members/[id]/pipeline-stage/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

function patch(body: unknown, id = MEMBER_ID) {
  return PATCH(
    new Request(`http://localhost/api/admin/members/${id}/pipeline-stage`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ id }) },
  );
}

describe('PATCH /api/admin/members/[id]/pipeline-stage leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ id: MEMBER_ID });
    h.updateMany.mockResolvedValue({ count: 1 });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await patch({ stage: 'placed' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await patch({ stage: 'placed' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it('currently treats invalid JSON as {} and returns Invalid body', async () => {
    const res = await patch('not-json');
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('Invalid body');
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it('returns 404 without a write for a foreign member', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await patch({ stage: 'placed' }, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.scopedOrg).toHaveBeenCalledWith(ORG_ID);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID, deletedAt: null },
      select: { id: true },
    });
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it('writes pipelineBoardStage through the actor org', async () => {
    const res = await patch({ stage: 'placed' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, pipelineBoardStage: 'placed' });
    expect(h.updateMany).toHaveBeenCalledWith({
      where: { id: MEMBER_ID },
      data: { pipelineBoardStage: 'placed' },
    });
  });

  it('clears the stage when the body sends null', async () => {
    const res = await patch({ stage: null });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, pipelineBoardStage: null });
    expect(h.updateMany).toHaveBeenCalledWith({
      where: { id: MEMBER_ID },
      data: { pipelineBoardStage: null },
    });
  });

  it('currently says Failed to update pipeline stage when the write throws', async () => {
    h.updateMany.mockRejectedValue(new Error('db down'));
    const res = await patch({ stage: 'certified' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to update pipeline stage' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});
