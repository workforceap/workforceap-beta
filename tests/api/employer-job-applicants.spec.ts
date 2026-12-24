// @vitest-environment node
/**
 * GET /api/employer/jobs/[id]/applicants lists applicants for a job owned
 * by the caller. Unsigned is 401; non-employer is 403 before the job read.
 * Member email PII is returned. Applicant rows are currently keyed by jobId
 * only — no student.organizationId (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getEmployerForUser: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextRequest extends Request {}
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextRequest: MockNextRequest, NextResponse: MockNextResponse, after: vi.fn() };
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

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: typeof prisma) => unknown)(prisma) : Promise.all(arg as unknown[]),
    ),
    job: { findFirst: h.findFirst },
    jobPostingApplication: { findMany: h.findMany },
  };
  return { prisma };
});

const { GET: listApplicants } = await import('@/app/api/employer/jobs/[id]/applicants/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const EMPLOYER_ID = '550e8400-e29b-41d4-a716-446655440002';
const JOB_ID = '550e8400-e29b-41d4-a716-446655440003';
const STUDENT_ID = '550e8400-e29b-41d4-a716-446655440004';
const APP_ID = '550e8400-e29b-41d4-a716-446655440005';

const APPLICANT = {
  id: APP_ID,
  status: 'pending',
  appliedAt: new Date('2026-11-15T00:00:00.000Z'),
  employerNotes: null,
  student: { id: STUDENT_ID, fullName: 'Pat Lee', email: 'pat@example.test' },
};

const params = { params: Promise.resolve({ id: JOB_ID }) };

function listRequest() {
  return new Request(`http://localhost/api/employer/jobs/${JOB_ID}/applicants`);
}

describe('GET /api/employer/jobs/[id]/applicants leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.findFirst.mockResolvedValue({ id: JOB_ID, title: 'Help Desk' });
    h.findMany.mockResolvedValue([APPLICANT]);
  });

  it('returns 401 before employer lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await listApplicants(listRequest() as never, params);
    expect(res.status).toBe(401);
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 403 before the job read when the caller is not an employer', async () => {
    h.getEmployerForUser.mockResolvedValue(null);
    const res = await listApplicants(listRequest() as never, params);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 404 without listing applicants when the job is missing or not the caller\'s posting', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await listApplicants(listRequest() as never, params);
    expect(res.status).toBe(404);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: JOB_ID, employerId: EMPLOYER_ID },
      select: { id: true, title: true },
    });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns member email PII and currently lists by jobId only (pinned)', async () => {
    const res = await listApplicants(listRequest() as never, params);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.applicants[0].student.email).toBe('pat@example.test');
    expect(h.findMany).toHaveBeenCalledWith({
      where: { jobId: JOB_ID },
      orderBy: { appliedAt: 'desc' },
      include: {
        student: { select: { id: true, fullName: true, email: true } },
      },
      take: 200,
    });
  });

  it('returns 500 when the applicant read throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await listApplicants(listRequest() as never, params);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
