// @vitest-environment node
/**
 * POST/DELETE /api/push/subscribe binds a browser push endpoint to the
 * caller. Unsigned is 401 before the configured check. Unconfigured is 503
 * before parse. DELETE is userId+endpoint. Public-https endpoint checks live
 * in sec-pack-2b-url-ssrf.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isConfigured: vi.fn(),
  upsert: vi.fn(),
  deleteMany: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/push/sendWebPush', () => ({
  isWebPushConfigured: () => h.isConfigured(),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    pushSubscription: { upsert: h.upsert, deleteMany: h.deleteMany },
  },
}));

const { POST, DELETE } = await import('@/app/api/push/subscribe/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc123';
const KEYS = { p256dh: 'p'.repeat(20), auth: 'a'.repeat(10) };

function postRequest(body?: unknown, headers?: Record<string, string>) {
  return new Request('http://localhost/api/push/subscribe', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'Mozilla/5.0 leftover-test',
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

function deleteRequest(body?: unknown) {
  return new Request('http://localhost/api/push/subscribe', {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('POST /api/push/subscribe leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.isConfigured.mockReturnValue(true);
    h.upsert.mockResolvedValue({ id: 'sub-1' });
  });

  it('returns 401 before the configured check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ endpoint: ENDPOINT, keys: KEYS }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isConfigured).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 503 before parse when push is unconfigured', async () => {
    h.isConfigured.mockReturnValue(false);
    const res = await POST(postRequest({ endpoint: ENDPOINT, keys: KEYS }) as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'Push notifications are not enabled on this deployment.',
    });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without upsert', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid subscription payload' });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('upserts the caller userId and sliced user-agent', async () => {
    const res = await POST(postRequest({ endpoint: ENDPOINT, keys: KEYS }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(h.upsert).toHaveBeenCalledWith({
      where: { endpoint: ENDPOINT },
      create: {
        userId: USER_ID,
        endpoint: ENDPOINT,
        p256dh: KEYS.p256dh,
        auth: KEYS.auth,
        userAgent: 'Mozilla/5.0 leftover-test',
      },
      update: { userId: USER_ID, p256dh: KEYS.p256dh, auth: KEYS.auth },
    });
  });
});

describe('DELETE /api/push/subscribe leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.deleteMany.mockResolvedValue({ count: 1 });
  });

  it('returns 401 before delete when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await DELETE(deleteRequest({ endpoint: ENDPOINT }) as never);
    expect(res.status).toBe(401);
    expect(h.deleteMany).not.toHaveBeenCalled();
  });

  it('returns 400 when endpoint is missing', async () => {
    const res = await DELETE(deleteRequest({}) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Missing endpoint' });
    expect(h.deleteMany).not.toHaveBeenCalled();
  });

  it('deletes by caller userId + endpoint', async () => {
    const res = await DELETE(deleteRequest({ endpoint: ENDPOINT }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(h.deleteMany).toHaveBeenCalledWith({
      where: { endpoint: ENDPOINT, userId: USER_ID },
    });
  });
});
