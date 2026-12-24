// @vitest-environment node
/**
 * GET/POST /api/member/job-applications is the dashboard application log.
 * Unsigned is 401. GET is caller userId, take 100. POST writes the caller
 * userId; SAVED skips points; APPLIED awards. Create failures currently
 * answer "Failed to create application" (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureUserInDb: vi.fn(),
  findMany: vi.fn(),
  create: vi.fn(),
  awardPoints: vi.fn(),
  trackEvent: vi.fn(),
  recentTools: vi.fn(),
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

vi.mock('@/lib/member/applicationAiFeedback', () => ({
  findRecentAiToolsForApplicationFeedback: h.recentTools,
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

const { GET, POST } = await import('@/app/api/member/job-applications/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const APP = {
  id: 'app-1',
  userId: USER_ID,
  company: 'Acme',
  role: 'Help desk',
  status: 'APPLIED',
  source: 'OTHER',
};

function getRequest() {
  return new NextRequest('http://localhost/api/member/job-applications');
}

function postRequest(body?: unknown) {
  return new NextRequest('http://localhost/api/member/job-applications', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('GET /api/member/job-applications leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.findMany.mockResolvedValue([APP]);
  });

  it('returns 401 before the list when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('lists only the caller userId and takes 100', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([APP]);
    expect(h.findMany).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  });

  it('returns 500 Failed to fetch applications when the list throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to fetch applications' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});

describe('POST /api/member/job-applications leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.create.mockResolvedValue(APP);
    h.awardPoints.mockResolvedValue({ awarded: true });
    h.trackEvent.mockResolvedValue(undefined);
    h.recentTools.mockResolvedValue([]);
  });

  it('returns 401 before provision when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ role: 'Help desk', company: 'Acme', appliedAt: null }) as never);
    expect(res.status).toBe(401);
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 400 Invalid data when role is missing', async () => {
    const res = await POST(postRequest({ company: 'Acme', appliedAt: null }) as never);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('Invalid data');
    expect(h.create).not.toHaveBeenCalled();
  });

  it('writes the caller userId, defaults APPLIED, and awards points', async () => {
    const res = await POST(
      postRequest({
        role: 'Help desk',
        company: 'Acme',
        appliedAt: '2026-12-01T00:00:00.000Z',
      }) as never,
    );
    expect(res.status).toBe(201);
    expect(h.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: USER_ID,
        role: 'Help desk',
        company: 'Acme',
        status: 'APPLIED',
        source: 'OTHER',
      }),
    });
    expect(h.awardPoints).toHaveBeenCalledWith(USER_ID, 'job_application', APP.id);
    expect(await res.json()).toEqual({
      application: APP,
      promptAiFeedback: false,
      recentTools: [],
    });
  });

  it('skips points when status is SAVED', async () => {
    h.create.mockResolvedValue({ ...APP, status: 'SAVED' });
    const res = await POST(
      postRequest({
        role: 'Help desk',
        company: 'Acme',
        appliedAt: null,
        status: 'SAVED',
      }) as never,
    );
    expect(res.status).toBe(201);
    expect(h.awardPoints).not.toHaveBeenCalled();
  });

  it('returns 500 Failed to create application when create throws', async () => {
    h.create.mockRejectedValue(new Error('unique failed'));
    const res = await POST(
      postRequest({ role: 'Help desk', company: 'Acme', appliedAt: null }) as never,
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to create application' });
    expect(h.awardPoints).not.toHaveBeenCalled();
  });
});
