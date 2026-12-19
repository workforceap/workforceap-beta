// @vitest-environment node
/**
 * POST/PATCH /api/admin/messages/thread/[threadId]/staff writes a
 * super-admin reply and stamps last-read. Unsigned is 401 before parse.
 * Non-super-admin is 403 before parse. Notification wording stays in
 * admin-message-notification.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isSuperAdmin: vi.fn(),
  canPost: vi.fn(),
  createMessage: vi.fn(),
  updateThread: vi.fn(),
  createNotification: vi.fn(),
  notifyEmail: vi.fn(),
  getSubjectOrganizationId: vi.fn(),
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
  isSuperAdmin: h.isSuperAdmin,
}));

vi.mock('@/lib/messages/counselorThread', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/messages/counselorThread')>()),
  assertStaffCanPost: h.canPost,
}));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    message: { create: h.createMessage },
    messageThread: { update: h.updateThread },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  return { prisma };
});

vi.mock('@/lib/notifications/create', () => ({
  createNotification: h.createNotification,
}));

vi.mock('@/lib/messages/notifyMemberOfStaffMessageEmail', () => ({
  notifyMemberOfStaffPortalMessageEmail: h.notifyEmail,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getSubjectOrganizationId: h.getSubjectOrganizationId,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  auditRequestMeta: vi.fn(() => ({})),
  logAuditEvent: vi.fn(async () => undefined),
}));

const { POST, PATCH } = await import('@/app/api/admin/messages/thread/[threadId]/staff/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const THREAD_ID = '550e8400-e29b-41d4-a716-446655440006';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const MESSAGE_ID = '550e8400-e29b-41d4-a716-446655440007';
const CREATED_AT = new Date('2026-12-17T10:00:00.000Z');

function post(body: unknown, threadId = THREAD_ID) {
  return POST(
    new Request(`http://localhost/api/admin/messages/thread/${threadId}/staff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ threadId }) },
  );
}

function patch(threadId = THREAD_ID) {
  return PATCH(
    new Request(`http://localhost/api/admin/messages/thread/${threadId}/staff`, {
      method: 'PATCH',
    }) as never,
    { params: Promise.resolve({ threadId }) },
  );
}

describe('POST /api/admin/messages/thread/[threadId]/staff leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isSuperAdmin.mockResolvedValue(true);
    h.canPost.mockResolvedValue(true);
    h.createMessage.mockResolvedValue({
      id: MESSAGE_ID,
      threadId: THREAD_ID,
      authorId: ADMIN_ID,
      body: 'Please send your resume.',
      createdAt: CREATED_AT,
    });
    h.updateThread.mockResolvedValue({ kind: 'member', memberId: MEMBER_ID });
    h.createNotification.mockResolvedValue(undefined);
    h.notifyEmail.mockResolvedValue(undefined);
    h.getSubjectOrganizationId.mockResolvedValue(ORG_ID);
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ body: 'Please send your resume.' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isSuperAdmin).not.toHaveBeenCalled();
    expect(h.createMessage).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not a super admin', async () => {
    h.isSuperAdmin.mockResolvedValue(false);
    const res = await post({ body: 'Please send your resume.' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.canPost).not.toHaveBeenCalled();
    expect(h.createMessage).not.toHaveBeenCalled();
  });

  it('returns 400 without a write when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.canPost).not.toHaveBeenCalled();
    expect(h.createMessage).not.toHaveBeenCalled();
  });

  it('returns 400 without a write for a blank message', async () => {
    const res = await post({ body: '   ' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Message cannot be empty' });
    expect(h.canPost).not.toHaveBeenCalled();
    expect(h.createMessage).not.toHaveBeenCalled();
  });

  it('returns 403 without a write when the super admin cannot post on the thread', async () => {
    h.canPost.mockResolvedValue(false);
    const res = await post({ body: 'Please send your resume.' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.createMessage).not.toHaveBeenCalled();
  });

  it('writes the caller as authorId and stamps staffUserId on the thread', async () => {
    const res = await post({ body: '  Please send your resume.  ' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      message: {
        id: MESSAGE_ID,
        threadId: THREAD_ID,
        authorId: ADMIN_ID,
        body: 'Please send your resume.',
        createdAt: CREATED_AT.toISOString(),
      },
    });
    expect(h.createMessage).toHaveBeenCalledWith({
      data: {
        threadId: THREAD_ID,
        authorId: ADMIN_ID,
        body: 'Please send your resume.',
      },
    });
    expect(h.updateThread).toHaveBeenCalledWith({
      where: { id: THREAD_ID },
      data: expect.objectContaining({ staffUserId: ADMIN_ID }),
      select: { kind: true, memberId: true },
    });
    expect(h.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: MEMBER_ID,
        type: 'message',
        body: 'Please send your resume.',
        data: expect.objectContaining({ threadId: THREAD_ID, authorId: ADMIN_ID }),
      }),
    );
  });

  it('returns 500 when the message write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.createMessage.mockRejectedValue(new Error('db down'));
    const res = await post({ body: 'Please send your resume.' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});

describe('PATCH /api/admin/messages/thread/[threadId]/staff leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isSuperAdmin.mockResolvedValue(true);
    h.canPost.mockResolvedValue(true);
    h.updateThread.mockResolvedValue({});
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await patch();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.updateThread).not.toHaveBeenCalled();
  });

  it('returns 403 before SQL when the caller is not a super admin', async () => {
    h.isSuperAdmin.mockResolvedValue(false);
    const res = await patch();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.canPost).not.toHaveBeenCalled();
    expect(h.updateThread).not.toHaveBeenCalled();
  });

  it('returns 403 without a write when the super admin cannot post on the thread', async () => {
    h.canPost.mockResolvedValue(false);
    const res = await patch();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.updateThread).not.toHaveBeenCalled();
  });

  it('stamps staffLastReadAt and staffUserId as the caller', async () => {
    const res = await patch();
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: true; staffLastReadAt: string };
    expect(body.ok).toBe(true);
    expect(h.updateThread).toHaveBeenCalledWith({
      where: { id: THREAD_ID },
      data: {
        staffLastReadAt: new Date(body.staffLastReadAt),
        staffUserId: ADMIN_ID,
      },
    });
  });

  it('returns 500 when the last-read write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.updateThread.mockRejectedValue(new Error('db down'));
    const res = await patch();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
