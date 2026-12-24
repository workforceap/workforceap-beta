// @vitest-environment node
/**
 * GET/POST /api/admin/members/[id]/notes. Unsigned is 401. Non-admin is 403
 * before tenant lookup. A foreign-org member 404s without reading or writing
 * notes. GET returns author email PII, take 500. POST writes caller authorId.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findMember: vi.fn(),
  findMany: vi.fn(),
  createNote: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
  captureApiError: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextResponse: MockNextResponse };
});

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
  withTenantScope: vi.fn(async (_orgId: string | null, fn: (db: unknown) => Promise<unknown>) => {
    const { prisma } = await import('@/lib/db/prisma');
    return fn(prisma);
  }),
}));

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    user: { findFirst: h.findMember },
    counselorNote: { findMany: h.findMany, create: h.createNote },
  },
}));

const { GET, POST } = await import('@/app/api/admin/members/[id]/notes/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const NOTE_ID = '550e8400-e29b-41d4-a716-446655440030';
const params = { params: Promise.resolve({ id: MEMBER_ID }) };

const NOTE = {
  id: NOTE_ID,
  memberId: MEMBER_ID,
  authorId: ADMIN_ID,
  content: 'Followed up on Coursera stall.',
  createdAt: new Date('2026-11-01T00:00:00.000Z'),
  author: { fullName: 'Ada Admin', email: 'ada@org.test' },
};

function getRequest() {
  return new Request(`http://localhost/api/admin/members/${MEMBER_ID}/notes`);
}

function postRequest(body?: unknown) {
  return new Request(`http://localhost/api/admin/members/${MEMBER_ID}/notes`, {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('GET /api/admin/members/[id]/notes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findMember.mockResolvedValue({ id: MEMBER_ID });
    h.findMany.mockResolvedValue([NOTE]);
  });

  it('returns 401 before lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never, params);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.findMember).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 403 without reading when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await GET(getRequest() as never, params);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.findMember).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 404 without notes when the member is outside the actor org', async () => {
    h.findMember.mockResolvedValue(null);
    const res = await GET(getRequest() as never, params);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns author email PII for an in-org member, take 500', async () => {
    const res = await GET(getRequest() as never, params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([
      {
        ...NOTE,
        createdAt: NOTE.createdAt.toISOString(),
      },
    ]);
    expect(h.findMany).toHaveBeenCalledWith({
      where: { memberId: MEMBER_ID },
      take: 500,
      orderBy: { createdAt: 'desc' },
      include: { author: { select: { fullName: true, email: true } } },
    });
  });

  it('returns 500 when the notes read throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never, params);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});

describe('POST /api/admin/members/[id]/notes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findMember.mockResolvedValue({ id: MEMBER_ID });
    h.createNote.mockResolvedValue(NOTE);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ content: 'hello' }) as never, params);
    expect(res.status).toBe(401);
    expect(h.findMember).not.toHaveBeenCalled();
    expect(h.createNote).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await POST(postRequest({ content: 'hello' }) as never, params);
    expect(res.status).toBe(403);
    expect(h.findMember).not.toHaveBeenCalled();
    expect(h.createNote).not.toHaveBeenCalled();
  });

  it('returns 400 for invalid JSON or blank content without write', async () => {
    const invalid = await POST(postRequest('{') as never, params);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'Note content required' });

    const blank = await POST(postRequest({ content: '' }) as never, params);
    expect(blank.status).toBe(400);
    expect(h.findMember).not.toHaveBeenCalled();
    expect(h.createNote).not.toHaveBeenCalled();
  });

  it('returns 404 without write when the member is outside the actor org', async () => {
    h.findMember.mockResolvedValue(null);
    const res = await POST(postRequest({ content: 'Followed up.' }) as never, params);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.createNote).not.toHaveBeenCalled();
  });

  it('creates the note as the caller authorId on the path memberId', async () => {
    const res = await POST(
      postRequest({ content: 'Followed up on Coursera stall.', authorId: 'spoof-admin' }) as never,
      params,
    );
    expect(res.status).toBe(201);
    expect(h.createNote).toHaveBeenCalledWith({
      data: { memberId: MEMBER_ID, authorId: ADMIN_ID, content: 'Followed up on Coursera stall.' },
      include: { author: { select: { fullName: true, email: true } } },
    });
    const body = await res.json();
    expect(body.author.email).toBe('ada@org.test');
  });

  it('returns 500 when create throws', async () => {
    h.createNote.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({ content: 'Followed up.' }) as never, params);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});
