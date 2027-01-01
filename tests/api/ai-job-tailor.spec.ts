// @vitest-environment node
/**
 * POST /api/ai/job-tailor/[jobId] spends an LLM tailor on the caller's
 * own resume. Unsigned is 401. Unconfigured AI is 503 before rate-limit.
 * Over-quota is 429 before the job read. Lookup is live + active-employer.
 * Short resume 409. Unavailable tailor 503 without persist. Caller userId
 * only — there is no act-on-behalf / body subject.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  denyMemberAi: vi.fn(),
  ifAiUnconfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  findJob: vi.fn(),
  getMemberResumePlainText: vi.fn(),
  tailorResumeForJob: vi.fn(),
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      }),
  },
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

// Who may use the tool is covered in tests/lib/member-ai-self-serve.spec.ts.
vi.mock('@/lib/auth/requireMemberAiAccess', () => ({
  denyUnlessMemberAiSelfServe: h.denyMemberAi,
}));

vi.mock('@/lib/ai/aiUnavailableResponse', () => ({
  ifAiUnconfigured: h.ifAiUnconfigured,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: { job: { findFirst: typeof h.findJob } }) => unknown) =>
      fn({ job: { findFirst: h.findJob } })),
  },
}));

vi.mock('@/lib/member/getMemberResumePlainText', () => ({
  getMemberResumePlainText: h.getMemberResumePlainText,
}));

vi.mock('@/lib/ai/jobTailor', () => {
  class JobTailorUnavailableError extends Error {
    constructor() {
      super('Resume tailoring is temporarily unavailable');
      this.name = 'JobTailorUnavailableError';
    }
  }
  return {
    tailorResumeForJob: h.tailorResumeForJob,
    JobTailorUnavailableError,
  };
});

const { POST } = await import('@/app/api/ai/job-tailor/[jobId]/route');
const { JobTailorUnavailableError } = await import('@/lib/ai/jobTailor');
const { ACTIVE_EMPLOYER_JOB_WHERE } = await import('@/lib/jobs/memberVisibleJob');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const JOB_ID = '550e8400-e29b-41d4-a716-446655440010';
const RESUME =
  'Pat Rivera\nHelp desk specialist with five years supporting Windows, Active Directory, and ticket queues in healthcare IT clinics.';
const JOB = {
  id: JOB_ID,
  title: 'Clinic help desk specialist',
  description: 'Support Windows workstations in a healthcare clinic.',
  requirements: ['Windows', 'Active Directory'],
  employer: { companyName: 'Clinic IT' },
};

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
    h.denyMemberAi.mockResolvedValue(null);
    h.ifAiUnconfigured.mockReturnValue(null);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.findJob.mockResolvedValue(JOB);
    h.getMemberResumePlainText.mockResolvedValue(RESUME);
    h.tailorResumeForJob.mockResolvedValue({
      matchScoreBefore: 40,
      matchScoreAfter: 70,
      tailoredResume: 'Pat Rivera — clinic help desk specialist',
      changes: ['Mirrored clinic vocabulary'],
      gaps: ['No ITIL'],
      aiToolResultId: 'r-1',
    });
  });

  it('returns 401 before AI-config when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest() as never, ctx());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ ok: false, error: 'Unauthorized' });
    expect(h.ifAiUnconfigured).not.toHaveBeenCalled();
    expect(h.findJob).not.toHaveBeenCalled();
  });

  it('stops at a member-access refusal before quota or spend', async () => {
    h.denyMemberAi.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
    );
    const res = await POST(postRequest() as never, ctx());
    expect(res.status).toBe(403);
    expect(h.denyMemberAi).toHaveBeenCalledWith(USER_ID);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.findJob).not.toHaveBeenCalled();
    expect(h.tailorResumeForJob).not.toHaveBeenCalled();
  });

  it('returns 503 before rate-limit when AI is unconfigured', async () => {
    h.ifAiUnconfigured.mockReturnValue(
      new Response(JSON.stringify({ error: 'unconfigured' }), { status: 503 }),
    );
    const res = await POST(postRequest() as never, ctx());
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/Career writing tools are not configured/);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.findJob).not.toHaveBeenCalled();
  });

  it('returns 429 before the job read when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest() as never, ctx());
    expect(res.status).toBe(429);
    expect((await res.json()).error).toMatch(/Rate limit exceeded/);
    expect(h.findJob).not.toHaveBeenCalled();
    expect(h.tailorResumeForJob).not.toHaveBeenCalled();
  });

  it('looks up a live job with ACTIVE_EMPLOYER_JOB_WHERE and 404s when missing', async () => {
    h.findJob.mockResolvedValue(null);
    const res = await POST(postRequest() as never, ctx());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ ok: false, error: 'Job not found' });
    expect(h.findJob).toHaveBeenCalledWith({
      where: { id: JOB_ID, status: 'live', AND: [ACTIVE_EMPLOYER_JOB_WHERE] },
      select: {
        id: true,
        title: true,
        description: true,
        requirements: true,
        employer: { select: { companyName: true } },
      },
    });
    expect(h.getMemberResumePlainText).not.toHaveBeenCalled();
  });

  it('returns 409 before tailor when the caller resume is too short', async () => {
    h.getMemberResumePlainText.mockResolvedValue('too short');
    const res = await POST(postRequest() as never, ctx());
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/We need your resume first/);
    expect(h.getMemberResumePlainText).toHaveBeenCalledWith(USER_ID, 8000, { preferOriginal: true });
    expect(h.tailorResumeForJob).not.toHaveBeenCalled();
  });

  it('tailors the caller resume only and returns scores', async () => {
    const res = await POST(postRequest() as never, ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      matchScoreBefore: 40,
      matchScoreAfter: 70,
      tailoredResume: 'Pat Rivera — clinic help desk specialist',
      changes: ['Mirrored clinic vocabulary'],
      gaps: ['No ITIL'],
      aiToolResultId: 'r-1',
    });
    expect(h.tailorResumeForJob).toHaveBeenCalledWith({
      userId: USER_ID,
      jobId: JOB_ID,
      jobTitle: 'Clinic help desk specialist',
      employerName: 'Clinic IT',
      jobDescription: 'Support Windows workstations in a healthcare clinic.',
      requirements: ['Windows', 'Active Directory'],
      resumeText: RESUME,
    });
  });

  it('returns 503 without a persist when the tailor is unavailable', async () => {
    h.tailorResumeForJob.mockRejectedValue(new JobTailorUnavailableError());
    const res = await POST(postRequest() as never, ctx());
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/nothing was saved/);
  });

  it('returns 500 when tailor throws a non-unavailable error', async () => {
    h.tailorResumeForJob.mockRejectedValue(new Error('provider down'));
    const res = await POST(postRequest() as never, ctx());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false, error: 'Internal server error' });
  });
});
