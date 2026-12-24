// @vitest-environment node
/**
 * POST/DELETE /api/member/saved-jobs writes the caller's saved-job ids.
 * Unsigned is 401 before parse. Invalid JSON / missing jobId 400.
 * POST upserts (userId, jobId) after the live/active-employer lookup.
 * DELETE is userId+jobId. GET take 500 lives in public-abuse-hardening.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { ACTIVE_EMPLOYER_JOB_WHERE } from '@/lib/jobs/memberVisibleJob';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureUserInDb: vi.fn(),
  jobFindFirst: vi.fn(),
  upsert: vi.fn(),
  deleteMany: vi.fn(),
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

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/db/prisma', () => {
  const tx = {
    job: { findFirst: h.jobFindFirst },
    savedJob: { upsert: h.upsert, deleteMany: h.deleteMany },
  };
  return {
    prisma: {
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    },
  };
});

const { POST, DELETE } = await import('@/app/api/member/saved-jobs/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const JOB_ID = '550e8400-e29b-41d4-a716-446655440020';

function postRequest(body?: unknown) {
  return new NextRequest('http://localhost/api/member/saved-jobs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

function deleteRequest(jobId?: string, inBody = false) {
  if (inBody) {
    return new NextRequest('http://localhost/api/member/saved-jobs', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId }),
    });
  }
  const url = new URL('http://localhost/api/member/saved-jobs');
  if (jobId) url.searchParams.set('jobId', jobId);
  return new NextRequest(url, { method: 'DELETE' });
}

describe('POST /api/member/saved-jobs leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.jobFindFirst.mockResolvedValue({ id: JOB_ID });
    h.upsert.mockResolvedValue({ userId: USER_ID, jobId: JOB_ID });
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ jobId: JOB_ID }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.jobFindFirst).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without provision', async () => {
    const res = await POST(postRequest('{'));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 400 when jobId is missing', async () => {
    const res = await POST(postRequest({}));
    expect(res.status).toBe(400);
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('upserts the caller userId after the live/active-employer lookup', async () => {
    const res = await POST(postRequest({ jobId: JOB_ID }));
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ saved: true });
    expect(h.jobFindFirst).toHaveBeenCalledWith({
      where: { id: JOB_ID, status: 'live', AND: [ACTIVE_EMPLOYER_JOB_WHERE] },
      select: { id: true },
    });
    expect(h.upsert).toHaveBeenCalledWith({
      where: { userId_jobId: { userId: USER_ID, jobId: JOB_ID } },
      update: {},
      create: { userId: USER_ID, jobId: JOB_ID },
    });
  });

  it('returns 500 when upsert throws', async () => {
    h.upsert.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({ jobId: JOB_ID }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});

describe('DELETE /api/member/saved-jobs leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.deleteMany.mockResolvedValue({ count: 1 });
  });

  it('returns 401 before delete when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await DELETE(deleteRequest(JOB_ID));
    expect(res.status).toBe(401);
    expect(h.deleteMany).not.toHaveBeenCalled();
  });

  it('returns 400 when jobId is missing', async () => {
    const res = await DELETE(deleteRequest());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'jobId is required' });
    expect(h.deleteMany).not.toHaveBeenCalled();
  });

  it('deletes by caller userId + query jobId', async () => {
    const res = await DELETE(deleteRequest(JOB_ID));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ saved: false });
    expect(h.deleteMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, jobId: JOB_ID },
    });
  });

  it('accepts jobId from the JSON body', async () => {
    const res = await DELETE(deleteRequest(JOB_ID, true));
    expect(res.status).toBe(200);
    expect(h.deleteMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, jobId: JOB_ID },
    });
  });

  it('returns 500 when deleteMany throws', async () => {
    h.deleteMany.mockRejectedValue(new Error('db down'));
    const res = await DELETE(deleteRequest(JOB_ID));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});
