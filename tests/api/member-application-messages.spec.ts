// @vitest-environment node
/**
 * GET/POST /api/member/applications/[id]/messages lists and writes
 * employer-thread messages for the caller. Unsigned is 401 before SQL.
 * A foreign application is 404 without a write. POST currently looks up
 * the row before parse (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  after: vi.fn(),
  notifyDiscord: vi.fn(),
}));

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return { ...actual, after: h.after };
});

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/notify/discord', () => ({
  notifyDiscord: h.notifyDiscord,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    jobPostingApplication: { findFirst: h.findFirst, update: h.update },
    applicationMessage: { create: h.create },
  },
}));

const { GET, POST } = await import('@/app/api/member/applications/[id]/messages/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const APP_ID = '550e8400-e29b-41d4-a716-4466554400aa';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

function ctx(id = APP_ID) {
  return { params: Promise.resolve({ id }) };
}

function getRequest(id = APP_ID) {
  return new Request(`http://localhost/api/member/applications/${id}/messages`);
}

function postRequest(body: unknown, id = APP_ID) {
  return new Request(`http://localhost/api/member/applications/${id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('GET /api/member/applications/[id]/messages leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.findFirst.mockResolvedValue({
      id: APP_ID,
      job: { title: 'Help Desk', employer: { companyName: 'Acme' } },
      messages: [
        {
          id: 'msg-1',
          body: 'Hello',
          createdAt: new Date('2026-12-01T10:00:00Z'),
          authorId: USER_ID,
          author: { fullName: 'Pat Member' },
          readAt: null,
        },
      ],
    });
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('reads the caller studentId and omits a foreign thread', async () => {
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(200);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: APP_ID, studentId: USER_ID },
      include: {
        job: {
          select: { title: true, employer: { select: { companyName: true } } },
        },
        messages: {
          orderBy: { createdAt: 'asc' },
          include: { author: { select: { fullName: true } } },
        },
      },
    });
    expect(await res.json()).toEqual({
      application: { id: APP_ID, employerName: 'Acme', jobTitle: 'Help Desk' },
      messages: [
        {
          id: 'msg-1',
          body: 'Hello',
          createdAt: '2026-12-01T10:00:00.000Z',
          authorName: 'Pat Member',
          isFromEmployer: false,
          readAt: null,
        },
      ],
    });
  });

  it('returns 404 without a write for a foreign application', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await GET(getRequest(FOREIGN_ID) as never, ctx(FOREIGN_ID));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Application not found' });
  });

  it('returns 500 when the lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findFirst.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});

describe('POST /api/member/applications/[id]/messages leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.findFirst.mockResolvedValue({ id: APP_ID });
    h.update.mockResolvedValue({});
    h.create.mockResolvedValue({
      id: 'msg-2',
      body: 'Thanks',
      createdAt: new Date('2026-12-01T11:00:00Z'),
      author: { fullName: 'Pat Member' },
    });
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ body: 'Thanks' }) as never, ctx());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('currently looks up the application before parse', async () => {
    const res = await POST(postRequest('not-json') as never, ctx());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid message' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: APP_ID, studentId: USER_ID },
      select: { id: true },
    });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 404 without a write for a foreign application even with a valid body', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await POST(postRequest({ body: 'Thanks' }, FOREIGN_ID) as never, ctx(FOREIGN_ID));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Application not found' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('creates the message as the caller and stamps lastApplicantMessageAt', async () => {
    const res = await POST(postRequest({ body: '  Thanks  ' }) as never, ctx());
    expect(res.status).toBe(200);
    expect(h.create).toHaveBeenCalledWith({
      data: { applicationId: APP_ID, authorId: USER_ID, body: 'Thanks' },
      include: { author: { select: { fullName: true } } },
    });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: APP_ID },
      data: { lastApplicantMessageAt: expect.any(Date) },
    });
    expect(h.after).toHaveBeenCalledTimes(1);
    expect(await res.json()).toEqual({
      message: {
        id: 'msg-2',
        body: 'Thanks',
        createdAt: '2026-12-01T11:00:00.000Z',
        authorName: 'Pat Member',
        isFromEmployer: false,
      },
    });
  });

  it('returns 500 when the write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.create.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({ body: 'Thanks' }) as never, ctx());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
