// @vitest-environment node
/**
 * GET/POST /api/member/applications is the member job-tracker. Unsigned is
 * 401 before provision. GET is caller userId, take 200. POST writes the
 * caller userId; SAVED skips points; APPLIED awards. Inner DB failures
 * currently answer "Database error" (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureUserInDb: vi.fn(),
  findMany: vi.fn(),
  create: vi.fn(),
  awardPoints: vi.fn(),
  trackEvent: vi.fn(),
  captureApiError: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/ensureUser', () => ({
  ensureUserInDb: h.ensureUserInDb,
}));

vi.mock('@/lib/member/points', () => ({
  awardPoints: h.awardPoints,
}));

vi.mock('@/lib/events/track', () => ({
  trackEvent: h.trackEvent,
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/audit', () => ({ auditLog: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: vi.fn(async () => undefined) }));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    jobApplication: { findMany: h.findMany, create: h.create },
    $transaction: vi.fn(async (fn: (tx: { jobApplication: { findMany: typeof h.findMany; create: typeof h.create } }) => unknown) =>
      fn({ jobApplication: { findMany: h.findMany, create: h.create } }),
    ),
  };
  return { prisma };
});

const { GET, POST } = await import('@/app/api/member/applications/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const APP = {
  id: 'app-1',
  userId: USER_ID,
  company: 'Acme',
  role: 'Help desk',
  status: 'SAVED',
};

function getRequest() {
  return new Request('http://localhost/api/member/applications');
}

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/member/applications', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('GET /api/member/applications leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.findMany.mockResolvedValue([APP]);
  });

  it('returns 401 before provision when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('lists only the caller userId and takes 200', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ applications: [APP] });
    expect(h.ensureUserInDb).toHaveBeenCalledWith(expect.objectContaining({ id: USER_ID }));
    expect(h.findMany).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  });

  it('returns 500 Database error when the list throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Database error' });
    expect(h.captureApiError).toHaveBeenCalled();
  });

  it('returns 500 Internal server error when getUser throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});

describe('POST /api/member/applications leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.create.mockResolvedValue(APP);
    h.awardPoints.mockResolvedValue({ awarded: true });
    h.trackEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ company: 'Acme', role: 'Help desk' }) as never);
    expect(res.status).toBe(401);
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without provision', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 400 when company is missing', async () => {
    const res = await POST(postRequest({ role: 'Help desk' }) as never);
    expect(res.status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('writes the caller userId and skips points for SAVED', async () => {
    const res = await POST(postRequest({ company: 'Acme', role: 'Help desk' }) as never);
    expect(res.status).toBe(200);
    expect(h.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: USER_ID,
        company: 'Acme',
        role: 'Help desk',
        status: 'SAVED',
        url: null,
      }),
    });
    expect(h.awardPoints).not.toHaveBeenCalled();
  });

  it('awards job_application points when status is APPLIED', async () => {
    h.create.mockResolvedValue({ ...APP, status: 'APPLIED' });
    const res = await POST(postRequest({ company: 'Acme', role: 'Help desk', status: 'APPLIED' }) as never);
    expect(res.status).toBe(200);
    expect(h.awardPoints).toHaveBeenCalledWith(USER_ID, 'job_application', APP.id);
  });

  it('returns 500 Database error when create throws', async () => {
    h.create.mockRejectedValue(new Error('unique failed'));
    const res = await POST(postRequest({ company: 'Acme', role: 'Help desk' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Database error' });
    expect(h.awardPoints).not.toHaveBeenCalled();
  });
});
