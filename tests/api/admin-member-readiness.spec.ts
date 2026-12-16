// @vitest-environment node
/**
 * GET/PATCH /api/admin/members/[id]/readiness reads and writes a tenant
 * member's checklist. Unsigned is 401 before SQL. GET take is 200 and
 * lastUpdatedBy is the completedBy fullName. PATCH currently looks up
 * the member before parse (pinned). completedBy is the caller userId.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
  findUnique: vi.fn(),
  upsert: vi.fn(),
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
    user: { findFirst: h.findFirst, findUnique: h.findUnique },
    readinessChecklist: { findMany: h.findMany, upsert: h.upsert },
  },
}));

const { GET, PATCH } = await import('@/app/api/admin/members/[id]/readiness/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';
const STAFF_ID = '550e8400-e29b-41d4-a716-446655440004';

function ctx(id = MEMBER_ID) {
  return { params: Promise.resolve({ id }) };
}

function getRequest(id = MEMBER_ID) {
  return new Request(`http://localhost/api/admin/members/${id}/readiness`);
}

function patch(body: unknown, id = MEMBER_ID) {
  return PATCH(
    new Request(`http://localhost/api/admin/members/${id}/readiness`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    ctx(id),
  );
}

describe('GET /api/admin/members/[id]/readiness leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID, email: 'admin@org.test' });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ id: MEMBER_ID });
    h.findMany.mockResolvedValue([
      {
        itemKey: 'career_path_selected',
        completed: true,
        completedAt: new Date('2026-12-01T10:00:00Z'),
        completedBy: STAFF_ID,
        notes: null,
        valueText: null,
        updatedAt: new Date('2026-12-01T10:00:00Z'),
      },
    ]);
    h.findUnique.mockResolvedValue({ fullName: 'Ada Counselor' });
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 403 before SQL when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('reads the actor org, take 200, and lastUpdatedBy fullName', async () => {
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(200);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: MEMBER_ID, organizationId: ORG_ID },
      select: { id: true },
    });
    expect(h.findMany).toHaveBeenCalledWith({
      where: { userId: MEMBER_ID },
      orderBy: { updatedAt: 'desc' },
      take: 200,
    });
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { id: STAFF_ID },
      select: { fullName: true },
    });
    const body = await res.json();
    expect(body.memberId).toBe(MEMBER_ID);
    expect(body.lastUpdatedBy).toBe('Ada Counselor');
    expect(body.lastUpdatedAt).toBe('2026-12-01T10:00:00.000Z');
    const career = body.sections[0].items.find((item: { key: string }) => item.key === 'career_path_selected');
    expect(career.completed).toBe(true);
  });

  it('returns 404 without a checklist read for a foreign member', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await GET(getRequest(FOREIGN_ID) as never, ctx(FOREIGN_ID));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 500 when the member lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findFirst.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});

describe('PATCH /api/admin/members/[id]/readiness leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({
      id: ADMIN_ID,
      email: 'admin@org.test',
      user_metadata: { full_name: 'Ada Admin' },
    });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ id: MEMBER_ID });
    h.upsert.mockResolvedValue({});
    h.findUnique.mockResolvedValue({ fullName: 'Ada Admin' });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await patch({ itemKey: 'career_path_selected', completed: true });
    expect(res.status).toBe(401);
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('currently looks up the member before parse', async () => {
    const res = await patch('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: MEMBER_ID, organizationId: ORG_ID },
      select: { id: true },
    });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 400 without an upsert when itemKey is missing', async () => {
    const res = await patch({ completed: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'itemKey required' });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 404 without a write for a foreign member', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await patch({ itemKey: 'career_path_selected', completed: true }, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('upserts completedBy as the caller userId', async () => {
    const res = await patch({ itemKey: 'career_path_selected', completed: true });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true, counselorName: 'Ada Admin' });
    expect(h.upsert).toHaveBeenCalledWith({
      where: { userId_itemKey: { userId: MEMBER_ID, itemKey: 'career_path_selected' } },
      create: expect.objectContaining({
        userId: MEMBER_ID,
        itemKey: 'career_path_selected',
        section: 1,
        completed: true,
        completedBy: ADMIN_ID,
      }),
      update: expect.objectContaining({
        completed: true,
        completedBy: ADMIN_ID,
      }),
    });
  });

  it('returns 500 when the upsert throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.upsert.mockRejectedValue(new Error('db down'));
    const res = await patch({ itemKey: 'career_path_selected', completed: true });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
