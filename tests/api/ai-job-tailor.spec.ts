// @vitest-environment node
/**
 * POST /api/ai/job-tailor/[jobId] spends an LLM call. Failures use
 * `{ ok: false, error }` (pinned). Unsigned is 401. Unconfigured AI is
 * 503 before rate-limit. Missing/inactive jobs are 404 before the resume
 * read. Short resume is 409. Unavailable tailor is 503 without persist.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  class JobTailorUnavailableError extends Error {
    constructor() {
      super('Resume tailoring is temporarily unavailable');
      this.name = 'JobTailorUnavailableError';
    }
  }
  return {
    getUser: vi.fn(),
    ifAiUnconfigured: vi.fn(),
    checkAIToolRateLimit: vi.fn(),
    jobFindFirst: vi.fn(),
    getMemberResumePlainText: vi.fn(),
    tailorResumeForJob: vi.fn(),
    JobTailorUnavailableError,
  };
});

vi.mock('next/server', () => {
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextResponse: MockNextResponse };
});

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/ai/aiUnavailableResponse', () => ({
  ifAiUnconfigured: h.ifAiUnconfigured,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? arg(prisma) : Promise.all(arg as never[]);
    }),
    job: { findFirst: h.jobFindFirst },
  },
}));

vi.mock('@/lib/member/getMemberResumePlainText', () => ({
  getMemberResumePlainText: h.getMemberResumePlainText,
}));

vi.mock('@/lib/ai/jobTailor', () => ({
  tailorResumeForJob: h.tailorResumeForJob,
  JobTailorUnavailableError: h.JobTailorUnavailableError,
}));

const { POST } = await import('@/app/api/ai/job-tailor/[jobId]/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const JOB_ID = '550e8400-e29b-41d4-a716-446655440010';

const RESUME =
  'Pat Rivera\nHelp desk specialist with five years supporting Windows, Active Directory, and ticket queues in healthcare IT. Trained three new hires on the queue.';

function postRequest() {
  return new Request(`http://localhost/api/ai/job-tailor/${JOB_ID}`, { method: 'POST' });
}

function ctx(jobId = JOB_ID) {
  return { params: Promise.resolve({ jobId }) };
}

describe('POST /api/ai/job-tailor/[jobId]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.ifAiUnconfigured.mockReturnValue(null);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.jobFindFirst.mockResolvedValue({
      id: JOB_ID,
      title: 'Help desk specialist',
      description: 'Windows and ticket queues.',
      requirements: ['Windows', 'Active Directory'],
      employer: { companyName: 'Clinic Co' },
    });
    h.getMemberResumePlainText.mockResolvedValue(RESUME);
    h.tailorResumeForJob.mockResolvedValue({
      matchScoreBefore: 40,
      matchScoreAfter: 62,
      tailoredResume: 'Pat Rivera, healthcare help desk.',
      changes: ['Led with ticket-queue volume'],
      gaps: ['No ServiceNow'],
      aiToolResultId: 'tool-1',
    });
  });

  it('returns 401 { ok: false } before AI-config when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest() as never, ctx() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: 'Unauthorized' });
    expect(h.ifAiUnconfigured).not.toHaveBeenCalled();
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.tailorResumeForJob).not.toHaveBeenCalled();
  });

  it('returns 503 before rate-limit when AI is unconfigured', async () => {
    h.ifAiUnconfigured.mockReturnValue(
      new Response(JSON.stringify({ error: 'unconfigured' }), { status: 503 }),
    );
    const res = await POST(postRequest() as never, ctx() as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      error: 'Career writing tools are not configured yet. Ask your counselor if you need help now.',
    });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.jobFindFirst).not.toHaveBeenCalled();
    expect(h.tailorResumeForJob).not.toHaveBeenCalled();
  });

  it('returns 429 before the job lookup when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest() as never, ctx() as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      ok: false,
      error: 'Rate limit exceeded. Please try again in a few minutes.',
    });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.jobFindFirst).not.toHaveBeenCalled();
    expect(h.tailorResumeForJob).not.toHaveBeenCalled();
  });

  it('returns 404 without reading the resume when the job is missing', async () => {
    h.jobFindFirst.mockResolvedValue(null);
    const res = await POST(postRequest() as never, ctx() as never);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'Job not found' });
    expect(h.jobFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: JOB_ID, status: 'live' }),
      }),
    );
    expect(h.getMemberResumePlainText).not.toHaveBeenCalled();
    expect(h.tailorResumeForJob).not.toHaveBeenCalled();
  });

  it('returns 409 without calling the model when the resume is too short', async () => {
    h.getMemberResumePlainText.mockResolvedValue('too short');
    const res = await POST(postRequest() as never, ctx() as never);
    expect(res.status).toBe(409);
    expect((await res.json()).ok).toBe(false);
    expect(h.getMemberResumePlainText).toHaveBeenCalledWith(USER_ID, 8000, {
      preferOriginal: true,
    });
    expect(h.tailorResumeForJob).not.toHaveBeenCalled();
  });

  it('passes the live job, caller resume, and employer name into the tailor', async () => {
    const res = await POST(postRequest() as never, ctx() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      matchScoreBefore: 40,
      matchScoreAfter: 62,
      tailoredResume: 'Pat Rivera, healthcare help desk.',
      changes: ['Led with ticket-queue volume'],
      gaps: ['No ServiceNow'],
      aiToolResultId: 'tool-1',
    });
    expect(h.tailorResumeForJob).toHaveBeenCalledWith({
      userId: USER_ID,
      jobId: JOB_ID,
      jobTitle: 'Help desk specialist',
      employerName: 'Clinic Co',
      jobDescription: 'Windows and ticket queues.',
      requirements: ['Windows', 'Active Directory'],
      resumeText: RESUME,
    });
  });

  it('returns 503 without persist when tailor throws JobTailorUnavailableError', async () => {
    h.tailorResumeForJob.mockRejectedValue(new h.JobTailorUnavailableError());
    const res = await POST(postRequest() as never, ctx() as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      error:
        'Our resume coach is taking a quick break — nothing was saved. Please try again in a few minutes.',
    });
  });

  it('returns 500 { ok: false } on an unexpected tailor throw', async () => {
    h.tailorResumeForJob.mockRejectedValue(new Error('boom'));
    const res = await POST(postRequest() as never, ctx() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: 'Internal server error' });
  });
});
