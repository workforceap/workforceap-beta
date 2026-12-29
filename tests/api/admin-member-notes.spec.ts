// @vitest-environment node
/**
 * GET/POST /api/admin/members/[id]/notes reads and writes counselor notes
 * on a tenant member. Unsigned is 401 before SQL. Non-admin is 403 before
 * org. GET take is 500 and currently includes author email PII (pinned).
 * POST currently parses before org lookup (pinned). authorId is the caller.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
  create: vi.fn(),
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
  withTenantScope: async (_orgId: string, fn: (db: { user: { findFirst: typeof h.findFirst } }) => unknown) =>
    fn({ user: { findFirst: h.findFirst } }),
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
  auditRequestMeta: vi.fn(() => ({})),
}));
vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function'
        ? (arg as (tx: unknown) => unknown)(prisma)
        : Promise.all(arg as unknown[]);
    }),
    counselorNote: { findMany: h.findMany, create: h.create },
  },
}));

const { GET, POST } = await import('@/app/api/admin/members/[id]/notes/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';
const NOTE_ID = '550e8400-e29b-41d4-a716-4466554400a1';

function ctx(id = MEMBER_ID) {
  return { params: Promise.resolve({ id }) };
}

function getRequest(id = MEMBER_ID) {
  return new Request(`http://localhost/api/admin/members/${id}/notes`);
}

function post(body: unknown, id = MEMBER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/members/${id}/notes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    ctx(id),
  );
}

const NOTE_ROW = {
  id: NOTE_ID,
  memberId: MEMBER_ID,
  authorId: ADMIN_ID,
  content: 'Ready for interview prep.',
  createdAt: new Date('2026-12-01T10:00:00Z'),
  author: { fullName: 'Ada Admin', email: 'ada@org.test' },
};

describe('GET /api/admin/members/[id]/notes leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ id: MEMBER_ID });
    h.findMany.mockResolvedValue([NOTE_ROW]);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 403 before org when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 404 without a notes read for a foreign member', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await GET(getRequest(FOREIGN_ID) as never, ctx(FOREIGN_ID));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID },
      select: { id: true },
    });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('reads actor-org membership, take 500, and currently includes author email', async () => {
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(200);
    expect(h.findMany).toHaveBeenCalledWith({
      where: { memberId: MEMBER_ID },
      take: 500,
      orderBy: { createdAt: 'desc' },
      include: { author: { select: { fullName: true, email: true } } },
    });
    const body = await res.json();
    expect(body).toHaveLength(1);
    expect(body[0].author).toEqual({ fullName: 'Ada Admin', email: 'ada@org.test' });
  });

  it('returns 500 when the notes read throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});

describe('POST /api/admin/members/[id]/notes leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ id: MEMBER_ID });
    h.create.mockResolvedValue(NOTE_ROW);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ content: 'Ready for interview prep.' });
    expect(res.status).toBe(401);
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await post({ content: 'Ready for interview prep.' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('currently parses before org lookup when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Note content required' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('currently uses "Note content required" when content is missing', async () => {
    const res = await post({});
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Note content required' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 404 without a write for a foreign member', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await post({ content: 'Ready for interview prep.' }, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('creates under the actor-org member and stamps caller authorId', async () => {
    const res = await post({ content: 'Ready for interview prep.', authorId: 'spoof-admin' });
    expect(res.status).toBe(201);
    expect(h.create).toHaveBeenCalledWith({
      data: { memberId: MEMBER_ID, authorId: ADMIN_ID, content: 'Ready for interview prep.' },
      include: { author: { select: { fullName: true, email: true } } },
    });
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ADMIN_ID,
        action: 'admin_counselor_note_create',
        targetType: 'user',
        targetId: MEMBER_ID,
        metadata: { noteId: NOTE_ID, contentLength: 'Ready for interview prep.'.length },
      }),
    );
  });

  it('returns 500 when the note write throws', async () => {
    h.create.mockRejectedValue(new Error('db down'));
    const res = await post({ content: 'Ready for interview prep.' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});
