// @vitest-environment node
/**
 * GET/POST /api/mentors/[id]/sessions lists and books sessions for the caller.
 * Unsigned is 401 before SQL/parse. GET is caller memberId + take 100.
 * POST 400/404/topic-column pins live in member-route-malformed-input and
 * mentor-session-topic.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findMany: vi.fn(),
  findFirst: vi.fn(),
  create: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    mentorSession: { findMany: h.findMany, create: h.create },
    mentor: { findFirst: h.findFirst },
  },
}));

const { GET, POST } = await import('@/app/api/mentors/[id]/sessions/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const MENTOR_ID = '550e8400-e29b-41d4-a716-446655440060';

function params(id = MENTOR_ID) {
  return { params: Promise.resolve({ id }) };
}

function getRequest(id = MENTOR_ID) {
  return new Request(`http://localhost/api/mentors/${id}/sessions`);
}

function postRequest(id: string, body?: unknown) {
  return new Request(`http://localhost/api/mentors/${id}/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('GET /api/mentors/[id]/sessions leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.findMany.mockResolvedValue([{ id: 'session-1', memberId: USER_ID }]);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never, params());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('lists the caller memberId sessions with take 100', async () => {
    const res = await GET(getRequest() as never, params());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sessions: [{ id: 'session-1', memberId: USER_ID }] });
    expect(h.findMany).toHaveBeenCalledWith({
      where: { mentorId: MENTOR_ID, memberId: USER_ID },
      orderBy: { scheduledAt: 'desc' },
      take: 100,
    });
  });

  it('returns 500 when the list throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never, params());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('POST /api/mentors/[id]/sessions leftover auth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.findFirst.mockResolvedValue({ id: MENTOR_ID });
    h.create.mockResolvedValue({ id: 'session-1' });
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(
      postRequest(MENTOR_ID, { scheduledAt: '2026-10-01T10:00', topic: 'Resume review' }) as never,
      params(),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 500 when create throws', async () => {
    h.create.mockRejectedValue(new Error('db down'));
    const res = await POST(
      postRequest(MENTOR_ID, { scheduledAt: '2026-10-01T10:00', topic: 'Resume review' }) as never,
      params(),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
