// @vitest-environment node
/**
 * POST /api/member/learning-progress upserts the caller's pathway row.
 * Unsigned is 401 before parse. Invalid JSON / missing pathwayId 400.
 * The unique key is userId+pathwayId. GET take 100 lives in
 * pathway-progress.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  upsert: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/audit', () => ({ auditLog: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: vi.fn(async () => undefined) }));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    learningProgress: { upsert: h.upsert },
    $transaction: vi.fn(async (fn: (tx: { learningProgress: { upsert: typeof h.upsert } }) => unknown) =>
      fn({ learningProgress: { upsert: h.upsert } }),
    ),
  };
  return { prisma };
});

const { POST } = await import('@/app/api/member/learning-progress/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const RECORD = {
  id: 'lp-1',
  userId: USER_ID,
  pathwayId: 'it-support',
  progress: 40,
  completed: false,
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/member/learning-progress', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('POST /api/member/learning-progress leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.upsert.mockResolvedValue(RECORD);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ pathwayId: 'it-support', progress: 40 }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without write', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 400 Validation failed when pathwayId is missing', async () => {
    const res = await POST(postRequest({ progress: 40 }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Validation failed' });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 400 when progress is out of range', async () => {
    const res = await POST(postRequest({ pathwayId: 'it-support', progress: 101 }) as never);
    expect(res.status).toBe(400);
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('upserts the caller userId and defaults progress 0 / completed false', async () => {
    const res = await POST(postRequest({ pathwayId: 'it-support' }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ progress: RECORD });
    expect(h.upsert).toHaveBeenCalledWith({
      where: { userId_pathwayId: { userId: USER_ID, pathwayId: 'it-support' } },
      create: {
        userId: USER_ID,
        pathwayId: 'it-support',
        progress: 0,
        completed: false,
      },
      update: {},
    });
  });

  it('writes the supplied progress and completed flags', async () => {
    const res = await POST(
      postRequest({ pathwayId: 'it-support', progress: 40, completed: true }) as never,
    );
    expect(res.status).toBe(200);
    expect(h.upsert).toHaveBeenCalledWith({
      where: { userId_pathwayId: { userId: USER_ID, pathwayId: 'it-support' } },
      create: {
        userId: USER_ID,
        pathwayId: 'it-support',
        progress: 40,
        completed: true,
      },
      update: { progress: 40, completed: true },
    });
  });

  it('returns 500 when upsert throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.upsert.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({ pathwayId: 'it-support' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });

  it('returns 500 when getUser throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await POST(postRequest({ pathwayId: 'it-support' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
