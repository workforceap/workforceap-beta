// @vitest-environment node
/**
 * GET /api/employer/messages lists the caller's employer staff thread.
 * POST writes a message. Unsigned is 401; non-employer is 403 before the
 * thread read. List take is 500. Over-quota is 429 before write.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getEmployerForUser: vi.fn(),
  getOrCreateEmployerMessageThread: vi.fn(),
  assertEmployerCanAccessThread: vi.fn(),
  checkMessageRateLimit: vi.fn(),
  findMany: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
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
  getEmployerForUser: h.getEmployerForUser,
}));

vi.mock('@/lib/messages/portalThreads', () => ({
  getOrCreateEmployerMessageThread: h.getOrCreateEmployerMessageThread,
  assertEmployerCanAccessThread: h.assertEmployerCanAccessThread,
}));

vi.mock('@/lib/messages/rateLimit', () => ({
  checkMessageRateLimit: h.checkMessageRateLimit,
}));

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
}));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: typeof prisma) => unknown)(prisma) : Promise.all(arg as unknown[]),
    ),
    message: { findMany: h.findMany, create: h.create },
    messageThread: { update: h.update },
  };
  return { prisma };
});

const { GET: listMessages, POST: postMessage } = await import('@/app/api/employer/messages/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const EMPLOYER_ID = '550e8400-e29b-41d4-a716-446655440002';
const THREAD_ID = '550e8400-e29b-41d4-a716-446655440003';
const MESSAGE_ID = '550e8400-e29b-41d4-a716-446655440004';
const CREATED_AT = new Date('2026-12-01T10:00:00.000Z');

const THREAD = {
  id: THREAD_ID,
  kind: 'employer',
  employerId: EMPLOYER_ID,
  portalUserLastReadAt: null,
  staffLastReadAt: null,
  staffUserId: null,
};

const MESSAGE = {
  id: MESSAGE_ID,
  threadId: THREAD_ID,
  authorId: USER_ID,
  body: 'We still need the candidate packet.',
  createdAt: CREATED_AT,
};

function listRequest() {
  return new Request('http://localhost/api/employer/messages');
}

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/employer/messages', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : {
          body: typeof body === 'string' ? body : JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        }),
  });
}

describe('GET /api/employer/messages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.getOrCreateEmployerMessageThread.mockResolvedValue(THREAD);
    h.findMany.mockResolvedValue([MESSAGE]);
  });

  it('returns 401 before employer lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await listMessages(listRequest() as never);
    expect(res.status).toBe(401);
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
    expect(h.getOrCreateEmployerMessageThread).not.toHaveBeenCalled();
  });

  it('returns 403 before the thread read when the caller is not an employer', async () => {
    h.getEmployerForUser.mockResolvedValue(null);
    const res = await listMessages(listRequest() as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getOrCreateEmployerMessageThread).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('lists the caller employer thread with take 500', async () => {
    const res = await listMessages(listRequest() as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.thread.id).toBe(THREAD_ID);
    expect(body.messages[0].body).toBe('We still need the candidate packet.');
    expect(h.getOrCreateEmployerMessageThread).toHaveBeenCalledWith(EMPLOYER_ID);
    expect(h.findMany).toHaveBeenCalledWith({
      where: { threadId: THREAD_ID },
      orderBy: { createdAt: 'asc' },
      take: 500,
    });
  });

  it('returns 500 when the message read throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await listMessages(listRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('POST /api/employer/messages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.checkMessageRateLimit.mockResolvedValue({ ok: true });
    h.getOrCreateEmployerMessageThread.mockResolvedValue(THREAD);
    h.assertEmployerCanAccessThread.mockResolvedValue(THREAD);
    h.create.mockResolvedValue(MESSAGE);
    h.update.mockResolvedValue(THREAD);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before employer lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await postMessage(postRequest({ body: 'Hello staff' }) as never);
    expect(res.status).toBe(401);
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not an employer', async () => {
    h.getEmployerForUser.mockResolvedValue(null);
    const res = await postMessage(postRequest('{') as never);
    expect(res.status).toBe(403);
    expect(h.checkMessageRateLimit).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without a write', async () => {
    const res = await postMessage(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 400 on a blank body without a write', async () => {
    const res = await postMessage(postRequest({ body: '   ' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Message cannot be empty' });
    expect(h.checkMessageRateLimit).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 429 before write when over quota', async () => {
    h.checkMessageRateLimit.mockResolvedValue({ ok: false, retryAfterMs: 12_000 });
    const res = await postMessage(postRequest({ body: 'Hello staff' }) as never);
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('12');
    expect(h.checkMessageRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.getOrCreateEmployerMessageThread).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('writes the caller body onto the employer thread', async () => {
    const res = await postMessage(postRequest({ body: '  Hello staff  ' }) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).message.body).toBe('We still need the candidate packet.');
    expect(h.getOrCreateEmployerMessageThread).toHaveBeenCalledWith(EMPLOYER_ID);
    expect(h.create).toHaveBeenCalledWith({
      data: { threadId: THREAD_ID, authorId: USER_ID, body: 'Hello staff' },
    });
  });

  it('returns 500 when the message write throws', async () => {
    h.create.mockRejectedValue(new Error('db down'));
    const res = await postMessage(postRequest({ body: 'Hello staff' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
