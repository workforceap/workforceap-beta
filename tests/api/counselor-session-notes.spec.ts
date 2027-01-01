// @vitest-environment node
/**
 * GET/POST/DELETE /api/counselor/members/[memberId]/session-notes hold
 * counselor PII. Unsigned is 401. Non-staff is 403 before member access.
 * Foreign members 403 without a note read/write. POST stamps caller authorId.
 * DELETE only removes the caller's own note.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isCounselor: vi.fn(),
  assertStaffCanAccessMemberRecord: vi.fn(),
  getActorOrganizationId: vi.fn(),
  noteFindMany: vi.fn(),
  noteCreate: vi.fn(),
  noteFindFirst: vi.fn(),
  noteDelete: vi.fn(),
  userFindFirst: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextRequest extends Request {}
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextRequest: MockNextRequest, NextResponse: MockNextResponse };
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
  isCounselor: h.isCounselor,
}));

vi.mock('@/lib/counselor/staffMemberAccess', () => ({
  assertStaffCanAccessMemberRecord: h.assertStaffCanAccessMemberRecord,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn(async (_orgId: unknown, fn: (db: unknown) => unknown) => {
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

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    advisorSessionNote: {
      findMany: h.noteFindMany,
      create: h.noteCreate,
      findFirst: h.noteFindFirst,
      delete: h.noteDelete,
    },
    user: { findFirst: h.userFindFirst },
  },
}));

const { GET, POST, DELETE } = await import('@/app/api/counselor/members/[memberId]/session-notes/route');

const COUNSELOR_ID = '550e8400-e29b-41d4-a716-446655440001';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440002';
const OTHER_MEMBER = '550e8400-e29b-41d4-a716-446655440003';
const NOTE_ID = '550e8400-e29b-41d4-a716-446655440004';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440010';
const NOTE = {
  id: NOTE_ID,
  memberId: MEMBER_ID,
  authorId: COUNSELOR_ID,
  content: 'Follow up on the CompTIA voucher.',
  author: { fullName: 'Jordan Counselor', email: 'jordan@example.test' },
};

function params(memberId = MEMBER_ID) {
  return { params: Promise.resolve({ memberId }) };
}

function getRequest() {
  return new Request(`http://localhost/api/counselor/members/${MEMBER_ID}/session-notes`);
}

function postRequest(body?: unknown) {
  return new Request(`http://localhost/api/counselor/members/${MEMBER_ID}/session-notes`, {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

function deleteRequest(body?: unknown) {
  return new Request(`http://localhost/api/counselor/members/${MEMBER_ID}/session-notes`, {
    method: 'DELETE',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('GET /api/counselor/members/[memberId]/session-notes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: COUNSELOR_ID, email: 'jordan@example.test' });
    h.isAdmin.mockResolvedValue(false);
    h.isCounselor.mockResolvedValue(true);
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(true);
    h.noteFindMany.mockResolvedValue([NOTE]);
  });

  it('returns 401 before the staff check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never, params());
    expect(res.status).toBe(401);
    expect(h.isCounselor).not.toHaveBeenCalled();
    expect(h.assertStaffCanAccessMemberRecord).not.toHaveBeenCalled();
    expect(h.noteFindMany).not.toHaveBeenCalled();
  });

  it('returns 403 before member access when the caller is not staff', async () => {
    h.isCounselor.mockResolvedValue(false);
    const res = await GET(getRequest() as never, params());
    expect(res.status).toBe(403);
    expect(h.assertStaffCanAccessMemberRecord).not.toHaveBeenCalled();
    expect(h.noteFindMany).not.toHaveBeenCalled();
  });

  it('returns 403 without reading notes when the member is out of roster', async () => {
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(false);
    const res = await GET(getRequest() as never, params(OTHER_MEMBER));
    expect(res.status).toBe(403);
    expect(h.assertStaffCanAccessMemberRecord).toHaveBeenCalledWith(COUNSELOR_ID, OTHER_MEMBER);
    expect(h.noteFindMany).not.toHaveBeenCalled();
  });

  it('lists the member notes with author email PII and take 50', async () => {
    const res = await GET(getRequest() as never, params());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([NOTE]);
    expect(h.noteFindMany).toHaveBeenCalledWith({
      where: { memberId: MEMBER_ID },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { author: { select: { fullName: true, email: true } } },
    });
  });

  it('returns 500 when the note read throws', async () => {
    h.noteFindMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never, params());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('POST /api/counselor/members/[memberId]/session-notes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: COUNSELOR_ID, email: 'jordan@example.test' });
    h.isAdmin.mockResolvedValue(false);
    h.isCounselor.mockResolvedValue(true);
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.userFindFirst.mockResolvedValue({ id: MEMBER_ID });
    h.noteCreate.mockResolvedValue(NOTE);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ content: 'Note' }) as never, params());
    expect(res.status).toBe(401);
    expect(h.noteCreate).not.toHaveBeenCalled();
  });

  it('returns 403 for a foreign member before parse', async () => {
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(false);
    const res = await POST(postRequest({ content: 'Note' }) as never, params(OTHER_MEMBER));
    expect(res.status).toBe(403);
    expect(h.noteCreate).not.toHaveBeenCalled();
  });

  it('returns 400 "Note content required" on invalid JSON after the access check', async () => {
    const res = await POST(postRequest('{') as never, params());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Note content required' });
    expect(h.assertStaffCanAccessMemberRecord).toHaveBeenCalledWith(COUNSELOR_ID, MEMBER_ID);
    expect(h.noteCreate).not.toHaveBeenCalled();
  });

  it('returns 404 without writing when the member is missing from the actor org', async () => {
    h.userFindFirst.mockResolvedValue(null);
    const res = await POST(postRequest({ content: 'Follow up on the voucher.' }) as never, params());
    expect(res.status).toBe(404);
    expect(h.getActorOrganizationId).toHaveBeenCalledWith(COUNSELOR_ID);
    expect(h.noteCreate).not.toHaveBeenCalled();
  });

  it('creates the note as the caller and ignores a body authorId', async () => {
    const res = await POST(
      postRequest({ content: 'Follow up on the voucher.', authorId: OTHER_MEMBER }) as never,
      params(),
    );
    expect(res.status).toBe(201);
    expect(h.noteCreate).toHaveBeenCalledWith({
      data: { memberId: MEMBER_ID, authorId: COUNSELOR_ID, content: 'Follow up on the voucher.' },
      include: { author: { select: { fullName: true, email: true } } },
    });
  });

  it('returns 500 when create throws', async () => {
    h.noteCreate.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({ content: 'Follow up on the voucher.' }) as never, params());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('DELETE /api/counselor/members/[memberId]/session-notes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: COUNSELOR_ID, email: 'jordan@example.test' });
    h.isAdmin.mockResolvedValue(false);
    h.isCounselor.mockResolvedValue(true);
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(true);
    h.noteFindFirst.mockResolvedValue({ id: NOTE_ID, authorId: COUNSELOR_ID });
    h.noteDelete.mockResolvedValue({ id: NOTE_ID });
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await DELETE(deleteRequest({ noteId: NOTE_ID }) as never, params());
    expect(res.status).toBe(401);
    expect(h.noteDelete).not.toHaveBeenCalled();
  });

  it('returns 404 without deleting when the note belongs to another author', async () => {
    h.noteFindFirst.mockResolvedValue(null);
    const res = await DELETE(deleteRequest({ noteId: NOTE_ID }) as never, params());
    expect(res.status).toBe(404);
    expect(h.noteFindFirst).toHaveBeenCalledWith({
      where: { id: NOTE_ID, memberId: MEMBER_ID, authorId: COUNSELOR_ID },
    });
    expect(h.noteDelete).not.toHaveBeenCalled();
  });

  it('deletes the caller-owned note by id', async () => {
    const res = await DELETE(deleteRequest({ noteId: NOTE_ID }) as never, params());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.noteDelete).toHaveBeenCalledWith({ where: { id: NOTE_ID } });
  });
});
