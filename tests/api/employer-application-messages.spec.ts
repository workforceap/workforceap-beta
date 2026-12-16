// @vitest-environment node
/**
 * GET/POST/PATCH /api/employer/applications/[id]/messages lists, writes,
 * and marks member messages read for the caller's employer. Unsigned is
 * 401 before the employer check. GET currently selects student email
 * but does not return it (pinned). POST currently looks up before parse
 * (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getEmployerForUser: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  updateMany: vi.fn(),
  after: vi.fn(),
  notifyDiscord: vi.fn(),
  checkMessageRateLimit: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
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

vi.mock('@/lib/auth/roles', () => ({
  getEmployerForUser: h.getEmployerForUser,
}));

vi.mock('@/lib/messages/rateLimit', () => ({
  checkMessageRateLimit: h.checkMessageRateLimit,
}));

vi.mock('@/lib/notify/discord', () => ({
  notifyDiscord: h.notifyDiscord,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: h.logAuditEvent }));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    jobPostingApplication: { findFirst: h.findFirst, update: h.update },
    applicationMessage: { create: h.create, updateMany: h.updateMany },
  },
}));

const { GET, POST, PATCH } = await import('@/app/api/employer/applications/[id]/messages/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const EMPLOYER_ID = '550e8400-e29b-41d4-a716-446655440002';
const STUDENT_ID = '550e8400-e29b-41d4-a716-446655440003';
const APP_ID = '550e8400-e29b-41d4-a716-4466554400aa';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

function ctx(id = APP_ID) {
  return { params: Promise.resolve({ id }) };
}

function getRequest(id = APP_ID) {
  return new Request(`http://localhost/api/employer/applications/${id}/messages`);
}

function postRequest(body: unknown, id = APP_ID) {
  return new Request(`http://localhost/api/employer/applications/${id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('GET /api/employer/applications/[id]/messages leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.findFirst.mockResolvedValue({
      id: APP_ID,
      student: { id: STUDENT_ID, fullName: 'Pat Member', email: 'pat@example.test' },
      job: { title: 'Help Desk' },
      messages: [
        {
          id: 'msg-1',
          body: 'Hello',
          createdAt: new Date('2026-12-01T10:00:00Z'),
          authorId: STUDENT_ID,
          author: { fullName: 'Pat Member' },
          readAt: null,
        },
      ],
    });
  });

  it('returns 401 before the employer check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 403 before SQL when the caller is not an employer', async () => {
    h.getEmployerForUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('binds the lookup to the caller employerId and currently omits student email from the JSON', async () => {
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(200);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: APP_ID, job: { employerId: EMPLOYER_ID } },
      include: {
        student: { select: { id: true, fullName: true, email: true } },
        job: { select: { title: true } },
        messages: {
          orderBy: { createdAt: 'asc' },
          include: { author: { select: { fullName: true } } },
        },
      },
    });
    const body = await res.json();
    expect(body).toEqual({
      application: { id: APP_ID, studentName: 'Pat Member', jobTitle: 'Help Desk' },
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
    expect(JSON.stringify(body)).not.toContain('pat@example.test');
  });

  it('returns 404 for a foreign application', async () => {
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

describe('POST /api/employer/applications/[id]/messages leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.findFirst.mockResolvedValue({ id: APP_ID, studentId: STUDENT_ID });
    h.checkMessageRateLimit.mockResolvedValue({ ok: true });
    h.create.mockResolvedValue({
      id: 'msg-2',
      body: 'Offer',
      createdAt: new Date('2026-12-01T12:00:00Z'),
      author: { fullName: 'Acme Recruiter' },
    });
    h.update.mockResolvedValue({});
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before the employer check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ body: 'Offer' }) as never, ctx());
    expect(res.status).toBe(401);
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('currently looks up the application before parse', async () => {
    const res = await POST(postRequest('not-json') as never, ctx());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid message' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: APP_ID, job: { employerId: EMPLOYER_ID } },
      select: { id: true, studentId: true },
    });
    expect(h.checkMessageRateLimit).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 429 after parse when the caller is over the message limit', async () => {
    h.checkMessageRateLimit.mockResolvedValue({ ok: false, retryAfterMs: 1500 });
    const res = await POST(postRequest({ body: 'Offer' }) as never, ctx());
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Too many messages. Please wait a moment.' });
    expect(res.headers.get('Retry-After')).toBe('2');
    expect(h.create).not.toHaveBeenCalled();
  });

  it('creates the message as the caller under the employer job', async () => {
    const res = await POST(postRequest({ body: '  Offer  ' }) as never, ctx());
    expect(res.status).toBe(200);
    expect(h.create).toHaveBeenCalledWith({
      data: { applicationId: APP_ID, authorId: USER_ID, body: 'Offer' },
      include: { author: { select: { fullName: true } } },
    });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: APP_ID },
      data: { lastEmployerMessageAt: expect.any(Date) },
    });
    expect(h.after).toHaveBeenCalledTimes(1);
  });

  it('returns 500 when the write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.create.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({ body: 'Offer' }) as never, ctx());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});

describe('PATCH /api/employer/applications/[id]/messages leftover reads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.findFirst.mockResolvedValue({ id: APP_ID, studentId: STUDENT_ID });
    h.updateMany.mockResolvedValue({ count: 1 });
  });

  it('returns 401 before the employer check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await PATCH(getRequest() as never, ctx());
    expect(res.status).toBe(401);
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('marks only the student author unread rows read for the caller employer', async () => {
    const res = await PATCH(getRequest() as never, ctx());
    expect(res.status).toBe(200);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: APP_ID, job: { employerId: EMPLOYER_ID } },
      select: { id: true, studentId: true },
    });
    expect(h.updateMany).toHaveBeenCalledWith({
      where: { applicationId: APP_ID, authorId: STUDENT_ID, readAt: null },
      data: { readAt: expect.any(Date) },
    });
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(typeof body.readAt).toBe('string');
  });

  it('returns 404 without a write for a foreign application', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await PATCH(getRequest(FOREIGN_ID) as never, ctx(FOREIGN_ID));
    expect(res.status).toBe(404);
    expect(h.updateMany).not.toHaveBeenCalled();
  });
});
