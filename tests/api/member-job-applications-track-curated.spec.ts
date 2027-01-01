// @vitest-environment node
/**
 * POST /api/member/job-applications/track-curated saves a live job into the
 * caller's tracker. Unsigned is 401 before provision. Currently provisions
 * before parse (pinned). Missing/invalid jobId is 400. Lookup is live +
 * active-employer. Create is caller userId SAVED/DIRECT. Inner throw currently
 * says "Failed to add to tracker" (pinned). Inactive-employer 404 lives in
 * member-jobs-inactive-employer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureUserInDb: vi.fn(),
  findFirst: vi.fn(),
  syncCuratedJobToTracker: vi.fn(),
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

vi.mock('@/lib/jobs/syncCuratedJobToTracker', () => ({
  syncCuratedJobToTracker: h.syncCuratedJobToTracker,
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    job: { findFirst: h.findFirst },
  },
}));

const { POST } = await import('@/app/api/member/job-applications/track-curated/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const JOB_ID = '550e8400-e29b-41d4-a716-446655440050';
const APP_ID = '550e8400-e29b-41d4-a716-446655440051';

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/member/job-applications/track-curated', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('POST /api/member/job-applications/track-curated leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.findFirst.mockResolvedValue({
      id: JOB_ID,
      title: 'Help desk',
      employer: { companyName: 'Acme Clinic' },
    });
    h.syncCuratedJobToTracker.mockResolvedValue({ id: APP_ID });
  });

  it('returns 401 before provision when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ jobId: JOB_ID }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('currently provisions before parse', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(
      expect.objectContaining({ error: 'Invalid body' }),
    );
    expect(h.ensureUserInDb).toHaveBeenCalledWith({ id: USER_ID, email: 'pat@example.test' });
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 400 without lookup when jobId is missing', async () => {
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(400);
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.syncCuratedJobToTracker).not.toHaveBeenCalled();
  });

  it('looks up a live active-employer job and saves SAVED/DIRECT for the caller', async () => {
    const res = await POST(postRequest({ jobId: JOB_ID }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, applicationId: APP_ID });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: JOB_ID, status: 'live', AND: [{ employer: { status: { not: 'inactive' } } }] },
      include: { employer: { select: { companyName: true } } },
    });
    expect(h.syncCuratedJobToTracker).toHaveBeenCalledWith(
      USER_ID,
      { id: JOB_ID, title: 'Help desk', employer: { companyName: 'Acme Clinic' } },
      { status: 'SAVED', markAppliedDate: false, source: 'DIRECT' },
    );
  });

  it('currently says Failed to add to tracker when sync throws', async () => {
    h.syncCuratedJobToTracker.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({ jobId: JOB_ID }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to add to tracker' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});
