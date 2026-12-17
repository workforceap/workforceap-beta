// @vitest-environment node
/**
 * POST /api/counselor/bulk-followup fans templated messages to guessed
 * member UUIDs. Unsigned is 401 before parse. Non-staff is 403 before
 * parse. Repeat-notification behavior stays in
 * counselor-bulk-followup-notify-guard.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isCounselor: vi.fn(),
  findMany: vi.fn(),
  canAccess: vi.fn(),
  getThread: vi.fn(),
  canPost: vi.fn(),
  lockRepeat: vi.fn(),
  createMessage: vi.fn(),
  persistEvent: vi.fn(),
  notify: vi.fn(),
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
  isAdmin: h.isAdmin,
  isCounselor: h.isCounselor,
}));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    user: { findMany: h.findMany },
    message: { create: h.createMessage },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  return { prisma };
});

vi.mock('@/lib/counselor/staffMemberAccess', () => ({
  assertStaffCanAccessMemberRecord: h.canAccess,
}));

vi.mock('@/lib/messages/counselorThread', () => ({
  getOrCreateMemberCounselorThread: h.getThread,
  assertStaffCanPost: h.canPost,
  normalizeMessageBody: (body: string) => ({ ok: true as const, body }),
}));

vi.mock('@/lib/counselor/bulkFollowUpGuard', () => ({
  BULK_FOLLOW_UP_REPEAT_ERROR: 'already_sent_recently',
  lockAndCheckRecentBulkFollowUp: h.lockRepeat,
  notifyMemberOfBulkFollowUp: h.notify,
}));

vi.mock('@/lib/events/track', () => ({ persistEvent: h.persistEvent }));
vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
}));

const { POST } = await import('@/app/api/counselor/bulk-followup/route');

const COUNSELOR_ID = '550e8400-e29b-41d4-a716-446655440001';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';
const THREAD_ID = '550e8400-e29b-41d4-a716-446655440006';
const MESSAGE_ID = '550e8400-e29b-41d4-a716-446655440007';

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/counselor/bulk-followup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
  );
}

describe('POST /api/counselor/bulk-followup leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: COUNSELOR_ID });
    h.isAdmin.mockResolvedValue(false);
    h.isCounselor.mockResolvedValue(true);
    h.findMany.mockResolvedValue([
      { id: MEMBER_ID, fullName: 'Jane Doe', email: 'jane@example.test', enrolledProgram: null },
    ]);
    h.canAccess.mockResolvedValue(true);
    h.getThread.mockResolvedValue({ id: THREAD_ID });
    h.canPost.mockResolvedValue(true);
    h.lockRepeat.mockResolvedValue(false);
    h.createMessage.mockResolvedValue({ id: MESSAGE_ID });
    h.persistEvent.mockResolvedValue(undefined);
    h.notify.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ memberIds: [MEMBER_ID], templateId: 'check_in' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isCounselor).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not staff', async () => {
    h.isCounselor.mockResolvedValue(false);
    const res = await post({ memberIds: [MEMBER_ID], templateId: 'check_in' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('currently treats invalid JSON as {} and answers memberIds required', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'memberIds required' });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 400 without a lookup for more than 50 ids', async () => {
    const memberIds = Array.from({ length: 51 }, (_, i) => `id-${i}`);
    const res = await post({ memberIds, templateId: 'check_in' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Cannot send more than 50 messages in one batch' });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('currently loads members by id without an organization filter', async () => {
    await post({ memberIds: [MEMBER_ID], templateId: 'check_in' });
    expect(h.findMany).toHaveBeenCalledWith({
      take: 50,
      where: { id: { in: [MEMBER_ID] }, deletedAt: null },
      select: { id: true, fullName: true, email: true, enrolledProgram: true },
    });
  });

  it('reports a missing id without creating a thread', async () => {
    h.findMany.mockResolvedValue([]);
    const res = await post({ memberIds: [FOREIGN_ID], templateId: 'check_in' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(expect.objectContaining({
      sent: 0,
      failed: 1,
      results: [{ memberId: FOREIGN_ID, ok: false, error: 'Member not found' }],
    }));
    expect(h.getThread).not.toHaveBeenCalled();
  });

  it('reports forbidden without creating a thread when staff access fails', async () => {
    h.canAccess.mockResolvedValue(false);
    const res = await post({ memberIds: [MEMBER_ID], templateId: 'check_in' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(expect.objectContaining({
      sent: 0,
      failed: 1,
      results: [{ memberId: MEMBER_ID, ok: false, error: 'Forbidden' }],
    }));
    expect(h.getThread).not.toHaveBeenCalled();
  });

  it('writes the caller as authorId for an in-caseload member', async () => {
    const res = await post({ memberIds: [MEMBER_ID], templateId: 'check_in' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(expect.objectContaining({
      ok: true,
      sent: 1,
      failed: 0,
      results: [{ memberId: MEMBER_ID, ok: true, messageId: MESSAGE_ID }],
    }));
    expect(h.createMessage).toHaveBeenCalledWith({
      data: {
        threadId: THREAD_ID,
        authorId: COUNSELOR_ID,
        body: "Hi Jane, how's training going? Reply with any blockers.",
      },
      select: { id: true },
    });
  });

  it('currently echoes a per-row throw as the result error and still answers 200', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getThread.mockRejectedValue(new Error('db down'));
    const res = await post({ memberIds: [MEMBER_ID], templateId: 'check_in' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(expect.objectContaining({
      sent: 0,
      failed: 1,
      results: [{ memberId: MEMBER_ID, ok: false, error: 'db down' }],
    }));
    spy.mockRestore();
  });

  it('returns 500 when staff resolution throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.isCounselor.mockRejectedValue(new Error('role lookup failed'));
    const res = await post({ memberIds: [MEMBER_ID], templateId: 'check_in' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
