// @vitest-environment node
/**
 * GET /api/admin/messages/thread/[threadId] returns member email PII to a
 * super-admin. Unsigned is 401. A non-super-admin is 403 before the thread
 * read. A soft-deleted member currently 404s as "Thread not found" (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isSuperAdmin: vi.fn(),
  findFirst: vi.fn(),
  findManyCounselors: vi.fn(),
  findFirstAssignment: vi.fn(),
  findManyMessages: vi.fn(),
  findManyUsers: vi.fn(),
  getSlaStatusForThreads: vi.fn(),
  captureApiError: vi.fn(),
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
  isSuperAdmin: h.isSuperAdmin,
}));

vi.mock('@/lib/messages/superAdminMessageQueries', () => ({
  getSlaStatusForThreads: h.getSlaStatusForThreads,
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: typeof prisma) => unknown)(prisma) : Promise.all(arg as unknown[]),
    ),
    messageThread: { findFirst: h.findFirst },
    counselor: { findMany: h.findManyCounselors },
    counselorAssignment: { findFirst: h.findFirstAssignment },
    message: { findMany: h.findManyMessages },
    user: { findMany: h.findManyUsers },
  };
  return { prisma };
});

const { GET } = await import('@/app/api/admin/messages/thread/[threadId]/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const THREAD_ID = '550e8400-e29b-41d4-a716-446655440099';
const COUNSELOR_ID = '550e8400-e29b-41d4-a716-446655440004';
const NOW = new Date('2026-12-01T00:00:00.000Z');

const MEMBER_THREAD = {
  id: THREAD_ID,
  kind: 'member',
  memberId: MEMBER_ID,
  counselorUserId: COUNSELOR_ID,
  employerId: null,
  partnerId: null,
  memberLastReadAt: NOW,
  counselorLastReadAt: NOW,
  updatedAt: NOW,
  member: { id: MEMBER_ID, fullName: 'Pat Rivera', email: 'pat@example.test', deletedAt: null },
  employer: null,
  partner: null,
  counselor: { id: 'c-1', fullName: 'Casey Counselor' },
};

function getRequest() {
  return new Request(`http://localhost/api/admin/messages/thread/${THREAD_ID}`);
}

const params = { params: Promise.resolve({ threadId: THREAD_ID }) };

describe('GET /api/admin/messages/thread/[threadId]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isSuperAdmin.mockResolvedValue(true);
    h.findFirst.mockResolvedValue(MEMBER_THREAD);
    h.findManyCounselors.mockResolvedValue([
      {
        userId: COUNSELOR_ID,
        user: { id: COUNSELOR_ID, fullName: 'Casey Counselor' },
        partner: { name: 'WorkforceAP' },
      },
    ]);
    h.findFirstAssignment.mockResolvedValue({ counselor: { userId: COUNSELOR_ID } });
    h.findManyMessages.mockResolvedValue([
      { id: 'm-1', threadId: THREAD_ID, authorId: MEMBER_ID, body: 'Need help', createdAt: NOW },
    ]);
    h.findManyUsers.mockResolvedValue([{ id: MEMBER_ID, fullName: 'Pat Rivera' }]);
    h.getSlaStatusForThreads.mockResolvedValue(new Map());
  });

  it('returns 401 before the super-admin check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never, params);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isSuperAdmin).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 403 before the thread read when the caller is not a super-admin', async () => {
    h.isSuperAdmin.mockResolvedValue(false);
    const res = await GET(getRequest() as never, params);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.isSuperAdmin).toHaveBeenCalledWith(ADMIN_ID);
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 404 without reading messages when the thread is missing', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await GET(getRequest() as never, params);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Thread not found' });
    expect(h.findManyMessages).not.toHaveBeenCalled();
  });

  it('returns 404 for a deleted member without reading messages (pinned copy)', async () => {
    h.findFirst.mockResolvedValue({
      ...MEMBER_THREAD,
      member: { ...MEMBER_THREAD.member, deletedAt: NOW },
    });
    const res = await GET(getRequest() as never, params);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Thread not found' });
    expect(h.findManyMessages).not.toHaveBeenCalled();
  });

  it('returns member email PII, takes 500 messages, and takes 500 counselors', async () => {
    const res = await GET(getRequest() as never, params);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.kind).toBe('member');
    expect(body.member).toEqual({
      id: MEMBER_ID,
      fullName: 'Pat Rivera',
      email: 'pat@example.test',
    });
    expect(body.messages).toEqual([
      {
        id: 'm-1',
        threadId: THREAD_ID,
        authorId: MEMBER_ID,
        body: 'Need help',
        createdAt: NOW.toISOString(),
        authorName: 'Pat Rivera',
        isFromMember: true,
      },
    ]);
    expect(h.findManyMessages).toHaveBeenCalledWith({
      where: { threadId: THREAD_ID },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
    expect(h.findManyCounselors).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { active: true },
        take: 500,
      }),
    );
    expect(h.findFirstAssignment).toHaveBeenCalledWith({
      where: { memberId: MEMBER_ID, active: true },
      select: { counselor: { select: { userId: true } } },
    });
  });

  it('returns employer contact email PII for an employer thread', async () => {
    h.findFirst.mockResolvedValue({
      ...MEMBER_THREAD,
      kind: 'employer',
      memberId: null,
      member: null,
      employerId: 'emp-1',
      employer: {
        id: 'emp-1',
        companyName: 'Acme',
        contactEmail: 'jobs@acme.test',
        userId: 'emp-user',
      },
    });
    const res = await GET(getRequest() as never, params);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.kind).toBe('employer');
    expect(body.employer).toEqual({
      id: 'emp-1',
      companyName: 'Acme',
      contactEmail: 'jobs@acme.test',
    });
    expect(h.findFirstAssignment).not.toHaveBeenCalled();
    expect(h.getSlaStatusForThreads).not.toHaveBeenCalled();
  });

  it('returns 500 when the thread read throws', async () => {
    h.findFirst.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never, params);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});
