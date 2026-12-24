// @vitest-environment node
/**
 * GET /api/employer/applications lists posting applicants. Unsigned is
 * 401. Non-employers 403 before the list. The payload includes member
 * email. The query is job.employerId only — no student.organizationId
 * (pinned, same leftover as the per-job applicants list). Take 100.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getEmployerForUser: vi.fn(),
  findMany: vi.fn(),
  captureApiError: vi.fn(),
}));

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

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    jobPostingApplication: { findMany: h.findMany },
    $transaction: vi.fn(async (fn: (tx: { jobPostingApplication: { findMany: typeof h.findMany } }) => unknown) =>
      fn({ jobPostingApplication: { findMany: h.findMany } }),
    ),
  };
  return { prisma };
});

const { GET } = await import('@/app/api/employer/applications/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const EMPLOYER_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440010';

function request(query = '') {
  return new NextRequest(`http://localhost/api/employer/applications${query}`);
}

const APPLICATION = {
  id: 'app-1',
  jobId: 'job-1',
  job: { id: 'job-1', title: 'Help desk' },
  student: { id: MEMBER_ID, fullName: 'Pat Rivera', email: 'pat@example.test' },
};

describe('GET /api/employer/applications leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.findMany.mockResolvedValue([APPLICATION]);
  });

  it('returns 401 before employer lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(request());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 403 before the list when the caller is not an employer', async () => {
    h.getEmployerForUser.mockResolvedValue(null);
    const res = await GET(request());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns member email PII and currently lists by job.employerId only (pinned)', async () => {
    const res = await GET(request());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([APPLICATION]);
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { job: { employerId: EMPLOYER_ID } },
        orderBy: { appliedAt: 'desc' },
        take: 100,
        include: {
          job: { select: { id: true, title: true } },
          student: { select: { id: true, fullName: true, email: true } },
        },
      }),
    );
    const where = h.findMany.mock.calls[0][0].where as Record<string, unknown>;
    expect(where).not.toHaveProperty('student');
  });

  it('filters by jobId and status without adding a student.organizationId predicate', async () => {
    const res = await GET(request('?jobId=job-1&status=interview&employerId=other-employer'));
    expect(res.status).toBe(200);
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          job: { employerId: EMPLOYER_ID },
          jobId: 'job-1',
          status: 'interview',
        },
      }),
    );
  });

  it('searches student email when q is set', async () => {
    const res = await GET(request('?q=pat@example.test'));
    expect(res.status).toBe(200);
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          job: { employerId: EMPLOYER_ID },
          OR: [
            { student: { fullName: { contains: 'pat@example.test', mode: 'insensitive' } } },
            { student: { email: { contains: 'pat@example.test', mode: 'insensitive' } } },
          ],
        },
      }),
    );
  });

  it('returns 500 when the list throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(request());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.captureApiError).toHaveBeenCalled();
  });

  it('returns 500 when getUser throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await GET(request());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
