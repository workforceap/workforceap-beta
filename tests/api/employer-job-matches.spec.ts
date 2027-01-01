// @vitest-environment node
/**
 * GET /api/employer/jobs/[id]/matches lists candidates for a live job owned
 * by the caller. PATCH updates match status. Unsigned is 401; non-employer
 * is 403 before the job read. Member email PII is returned. Match rows are
 * currently keyed by jobId only — no student.organizationId (pinned KB-04).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getEmployerForUser: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
  findMatch: vi.fn(),
  update: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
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
  return { NextRequest: MockNextRequest, NextResponse: MockNextResponse };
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

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
}));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: typeof prisma) => unknown)(prisma) : Promise.all(arg as unknown[]),
    ),
    job: { findFirst: h.findFirst },
    aIJobMatch: { findMany: h.findMany, findFirst: h.findMatch, update: h.update },
  };
  return { prisma };
});

const { GET: listMatches } = await import('@/app/api/employer/jobs/[id]/matches/route');
const { PATCH: patchMatch } = await import('@/app/api/employer/jobs/[id]/matches/[studentId]/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const EMPLOYER_ID = '550e8400-e29b-41d4-a716-446655440002';
const JOB_ID = '550e8400-e29b-41d4-a716-446655440003';
const STUDENT_ID = '550e8400-e29b-41d4-a716-446655440004';
const MATCH_ID = '550e8400-e29b-41d4-a716-446655440005';

const MATCH = {
  id: MATCH_ID,
  jobId: JOB_ID,
  studentId: STUDENT_ID,
  matchScore: 70,
  matchReasons: ['Enrolled in suggested program: google-it-support'],
  status: 'suggested',
  student: { id: STUDENT_ID, fullName: 'Pat Lee', email: 'pat@example.test', enrolledProgram: 'google-it-support' },
};

const listParams = { params: Promise.resolve({ id: JOB_ID }) };
const patchParams = { params: Promise.resolve({ id: JOB_ID, studentId: STUDENT_ID }) };

function listRequest() {
  return new Request(`http://localhost/api/employer/jobs/${JOB_ID}/matches`);
}

function patchRequest(body?: unknown) {
  return new Request(`http://localhost/api/employer/jobs/${JOB_ID}/matches/${STUDENT_ID}`, {
    method: 'PATCH',
    ...(body === undefined
      ? {}
      : {
          body: typeof body === 'string' ? body : JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        }),
  });
}

describe('GET /api/employer/jobs/[id]/matches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.findFirst.mockResolvedValue({ id: JOB_ID, title: 'Help Desk' });
    h.findMany.mockResolvedValue([MATCH]);
  });

  it('returns 401 before employer lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await listMatches(listRequest() as never, listParams);
    expect(res.status).toBe(401);
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 403 before the job read when the caller is not an employer', async () => {
    h.getEmployerForUser.mockResolvedValue(null);
    const res = await listMatches(listRequest() as never, listParams);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 404 without listing matches when the job is missing or not the caller\'s live posting', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await listMatches(listRequest() as never, listParams);
    expect(res.status).toBe(404);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: JOB_ID, employerId: EMPLOYER_ID, status: 'live' },
      select: { id: true, title: true },
    });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns member email PII and currently lists by jobId only (pinned)', async () => {
    const res = await listMatches(listRequest() as never, listParams);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.matches[0].student.email).toBe('pat@example.test');
    expect(h.findMany).toHaveBeenCalledWith({
      where: { jobId: JOB_ID },
      orderBy: { matchScore: 'desc' },
      include: {
        student: { select: { id: true, fullName: true, email: true, enrolledProgram: true } },
      },
      take: 100,
    });
  });

  it('returns 500 when the match read throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await listMatches(listRequest() as never, listParams);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('PATCH /api/employer/jobs/[id]/matches/[studentId]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.findFirst.mockResolvedValue({ id: JOB_ID });
    h.findMatch.mockResolvedValue({ id: MATCH_ID, jobId: JOB_ID, studentId: STUDENT_ID });
    h.update.mockResolvedValue({ ...MATCH, status: 'contacted' });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before employer lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await patchMatch(patchRequest({ status: 'contacted' }) as never, patchParams);
    expect(res.status).toBe(401);
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not an employer', async () => {
    h.getEmployerForUser.mockResolvedValue(null);
    const res = await patchMatch(patchRequest('{') as never, patchParams);
    expect(res.status).toBe(403);
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without a job lookup', async () => {
    const res = await patchMatch(patchRequest('{') as never, patchParams);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid body' });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 400 for an unknown status without writing', async () => {
    const res = await patchMatch(patchRequest({ status: 'ghosted' }) as never, patchParams);
    expect(res.status).toBe(400);
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 404 without a match write when the job is not the caller\'s live posting', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await patchMatch(patchRequest({ status: 'contacted' }) as never, patchParams);
    expect(res.status).toBe(404);
    expect(h.findMatch).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 404 without a write when the match row is missing', async () => {
    h.findMatch.mockResolvedValue(null);
    const res = await patchMatch(patchRequest({ status: 'contacted' }) as never, patchParams);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Match not found' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('updates the owned match and returns student email PII', async () => {
    const res = await patchMatch(patchRequest({ status: 'contacted' }) as never, patchParams);
    expect(res.status).toBe(200);
    expect((await res.json()).student.email).toBe('pat@example.test');
    expect(h.findMatch).toHaveBeenCalledWith({ where: { jobId: JOB_ID, studentId: STUDENT_ID } });
    expect(h.update).toHaveBeenCalledWith({
      where: { id: MATCH_ID },
      data: { status: 'contacted', statusUpdatedAt: expect.any(Date) },
      include: { student: { select: { id: true, fullName: true, email: true } } },
    });
  });

  it('returns 500 when the match write throws', async () => {
    h.update.mockRejectedValue(new Error('db down'));
    const res = await patchMatch(patchRequest({ status: 'contacted' }) as never, patchParams);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
