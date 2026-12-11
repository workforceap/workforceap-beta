// @vitest-environment node
/**
 * Sec Pack 2B — tenant isolation on admin Coursera tools, employer LOI,
 * interview transcript recipients and saved jobs (#2946, #2956, #2965, #2970).
 * Each case asserts the safe behavior; each failed against origin/master.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  isEmployer: vi.fn(),
  getActorOrganizationId: vi.fn(),
  auditCourseraLinkHealth: vi.fn(),
  autoHealUnmatchedXapiEvents: vi.fn(),
  employerUpsert: vi.fn(),
  hiringIntentCreate: vi.fn(),
  userFindUnique: vi.fn(),
  userFindMany: vi.fn(),
  aiToolFindMany: vi.fn(),
  jobFindFirst: vi.fn(),
  jobFindUnique: vi.fn(),
  savedJobUpsert: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  claudeChat: vi.fn(),
  sendTranscript: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/auth/roles', () => ({
  isAdmin: mocks.isAdmin,
  isSuperAdmin: mocks.isSuperAdmin,
  isEmployer: mocks.isEmployer,
}));
vi.mock('@/lib/tenant/organization', () => ({ getActorOrganizationId: mocks.getActorOrganizationId }));
vi.mock('@/lib/coursera/linkHealth', () => ({ auditCourseraLinkHealth: mocks.auditCourseraLinkHealth }));
vi.mock('@/lib/xapi/reprocess', () => ({ autoHealUnmatchedXapiEvents: mocks.autoHealUnmatchedXapiEvents }));
vi.mock('@/lib/audit', () => ({ auditLog: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
  auditRequestMeta: vi.fn(() => ({})),
}));
vi.mock('@/lib/auth/ensureUser', () => ({ ensureUserInDb: vi.fn(async () => undefined) }));
vi.mock('@/lib/ai/saveResult', () => ({ saveAIToolResult: vi.fn(async () => undefined) }));
vi.mock('@/lib/ai/anthropicChat', () => ({ claudeChat: mocks.claudeChat }));
vi.mock('@/lib/coach/memory', () => ({ updateCoachMemory: vi.fn(async () => undefined) }));
vi.mock('@/lib/email', () => ({ sendVoiceInterviewTranscriptEmail: mocks.sendTranscript }));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({ checkAIToolRateLimit: mocks.checkAIToolRateLimit }));
vi.mock('@/lib/db/prisma', () => {
  const client = {
    employer: { upsert: mocks.employerUpsert },
    employerHiringIntent: { create: mocks.hiringIntentCreate },
    user: { findUnique: mocks.userFindUnique, findMany: mocks.userFindMany },
    aIToolResult: { findMany: mocks.aiToolFindMany },
    job: { findFirst: mocks.jobFindFirst, findUnique: mocks.jobFindUnique },
    savedJob: { upsert: mocks.savedJobUpsert },
  };
  return {
    prisma: {
      ...client,
      $transaction: async (fn: (tx: typeof client) => unknown) => fn(client),
    },
  };
});

import { GET as linkHealthGet } from '@/app/api/admin/coursera/link-health/route';
import { POST as autoHealPost } from '@/app/api/admin/coursera/auto-heal/route';
import { POST as loiPost } from '@/app/api/employer/loi/route';
import { GET as interviewHistoryGet, POST as interviewHistoryPost } from '@/app/api/interview/history/route';
import { POST as savedJobsPost } from '@/app/api/member/saved-jobs/route';
import { ACTIVE_EMPLOYER_JOB_WHERE } from '@/lib/jobs/memberVisibleJob';

const ADMIN = { id: 'admin-a', email: 'admin@a.test' };
const MEMBER = { id: 'member-a', email: 'member@a.test' };

function jsonRequest(url: string, body: unknown, method = 'POST') {
  return new Request(`http://localhost${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }) as any;
}

function adminRequest(method: string) {
  return new Request('http://localhost/api/admin/coursera', { method }) as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isAdmin.mockResolvedValue(true);
  mocks.isSuperAdmin.mockResolvedValue(false);
  mocks.isEmployer.mockResolvedValue(true);
  mocks.getActorOrganizationId.mockResolvedValue('org-a');
  mocks.auditCourseraLinkHealth.mockResolvedValue({ identityMappings: 1 });
  mocks.autoHealUnmatchedXapiEvents.mockResolvedValue({ processed: 0, matched: 0, errors: 0, details: [] });
  mocks.checkAIToolRateLimit.mockResolvedValue({ success: true });
});

describe('GET /api/admin/coursera/link-health (#2946)', () => {
  it('401 when signed out, 403 for a signed-in non-admin', async () => {
    mocks.getUser.mockResolvedValueOnce(null);
    expect((await linkHealthGet(adminRequest('GET'))).status).toBe(401);

    mocks.getUser.mockResolvedValueOnce(MEMBER);
    mocks.isAdmin.mockResolvedValueOnce(false);
    expect((await linkHealthGet(adminRequest('GET'))).status).toBe(403);
    expect(mocks.auditCourseraLinkHealth).not.toHaveBeenCalled();
  });

  it('scopes an org admin to their own organization', async () => {
    mocks.getUser.mockResolvedValue(ADMIN);
    const res = await linkHealthGet(adminRequest('GET'));
    expect(res.status).toBe(200);
    expect(mocks.auditCourseraLinkHealth).toHaveBeenCalledWith({ organizationId: 'org-a' });
  });

  it('keeps the global audit for super admins only', async () => {
    mocks.getUser.mockResolvedValue(ADMIN);
    mocks.isSuperAdmin.mockResolvedValue(true);
    await linkHealthGet(adminRequest('GET'));
    expect(mocks.auditCourseraLinkHealth).toHaveBeenCalledWith();
    expect(mocks.getActorOrganizationId).not.toHaveBeenCalled();
  });

  it('fails closed with 403 when the admin org cannot be resolved', async () => {
    mocks.getUser.mockResolvedValue(ADMIN);
    mocks.getActorOrganizationId.mockRejectedValue(new Error('no user row'));
    expect((await linkHealthGet(adminRequest('GET'))).status).toBe(403);
    expect(mocks.auditCourseraLinkHealth).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/coursera/auto-heal (#2946)', () => {
  it('401 when signed out, 403 for a signed-in non-admin', async () => {
    mocks.getUser.mockResolvedValueOnce(null);
    expect((await autoHealPost(adminRequest('POST'))).status).toBe(401);
    mocks.getUser.mockResolvedValueOnce(MEMBER);
    mocks.isAdmin.mockResolvedValueOnce(false);
    expect((await autoHealPost(adminRequest('POST'))).status).toBe(403);
    expect(mocks.autoHealUnmatchedXapiEvents).not.toHaveBeenCalled();
  });

  it('heals only the org admin tenant', async () => {
    mocks.getUser.mockResolvedValue(ADMIN);
    expect((await autoHealPost(adminRequest('POST'))).status).toBe(200);
    expect(mocks.autoHealUnmatchedXapiEvents).toHaveBeenCalledWith(200, { organizationId: 'org-a' });
  });

  it('runs the global pass for super admins', async () => {
    mocks.getUser.mockResolvedValue(ADMIN);
    mocks.isSuperAdmin.mockResolvedValue(true);
    await autoHealPost(adminRequest('POST'));
    expect(mocks.autoHealUnmatchedXapiEvents).toHaveBeenCalledWith(200);
  });

  it('fails closed with 403 when the admin org cannot be resolved', async () => {
    mocks.getUser.mockResolvedValue(ADMIN);
    mocks.getActorOrganizationId.mockRejectedValue(new Error('no user row'));
    expect((await autoHealPost(adminRequest('POST'))).status).toBe(403);
    expect(mocks.autoHealUnmatchedXapiEvents).not.toHaveBeenCalled();
  });
});

describe('POST /api/employer/loi (#2956)', () => {
  const body = {
    companyName: 'Acme',
    contactName: 'Pat',
    contactEmail: 'pat@acme.test',
    contactPhone: '5125550100',
    hiringCommitment: '6-10',
    preferredPrograms: ['it-support'],
  };

  beforeEach(() => {
    mocks.getUser.mockResolvedValue({ id: 'employer-1' });
    mocks.employerUpsert.mockResolvedValue({ id: 'emp-1' });
    mocks.hiringIntentCreate.mockResolvedValue({ id: 'intent-1' });
  });

  it('stamps the actor organization on a new Employer and never writes "undefined" notes', async () => {
    const res = await loiPost(jsonRequest('/api/employer/loi', body));
    expect(res.status).toBe(200);
    const upsert = mocks.employerUpsert.mock.calls[0][0];
    expect(upsert.create.organizationId).toBe('org-a');
    const notes = mocks.hiringIntentCreate.mock.calls[0][0].data.notes as string;
    expect(notes).not.toContain('undefined');
    expect(notes.startsWith('Preferred programs: it-support')).toBe(true);
  });

  it('keeps the employer message first when one is given', async () => {
    await loiPost(jsonRequest('/api/employer/loi', { ...body, message: 'Hiring this spring' }));
    const notes = mocks.hiringIntentCreate.mock.calls[0][0].data.notes as string;
    expect(notes.startsWith('Hiring this spring\n\nPreferred programs:')).toBe(true);
  });

  it('403s and writes nothing when the actor org cannot be resolved', async () => {
    mocks.getActorOrganizationId.mockRejectedValue(new Error('no user row'));
    const res = await loiPost(jsonRequest('/api/employer/loi', body));
    expect(res.status).toBe(403);
    expect(mocks.employerUpsert).not.toHaveBeenCalled();
  });
});

describe('/api/interview/history (#2970)', () => {
  beforeEach(() => {
    mocks.getUser.mockResolvedValue(MEMBER);
    mocks.aiToolFindMany.mockResolvedValue([]);
  });

  it.each([
    ['-5', 10],
    ['0', 10],
    ['abc', 10],
    ['3', 3],
    ['500', 50],
  ])('GET clamps limit=%s to take=%d', async (raw, take) => {
    await interviewHistoryGet(new Request(`http://localhost/api/interview/history?limit=${raw}`) as any);
    expect(mocks.aiToolFindMany.mock.calls[0][0].take).toBe(take);
  });

  const validPost = {
    sessionId: 's-1',
    role: 'Help desk',
    interviewType: 'behavioral',
    answers: ['I fixed the printer.'],
    questions: ['Tell me about a time.'],
  };

  it('POST consumes the AI rate limit once per request', async () => {
    mocks.claudeChat.mockResolvedValue('Good job.');
    mocks.userFindUnique.mockResolvedValue({ fullName: 'Pat', email: MEMBER.email, organizationId: 'org-a' });
    mocks.userFindMany.mockResolvedValue([]);
    const res = await interviewHistoryPost(jsonRequest('/api/interview/history', validPost));
    expect(res.status).toBe(200);
    expect(mocks.checkAIToolRateLimit).toHaveBeenCalledTimes(1);
  });

  it('emails only this org admins and super admins, never soft-deleted users', async () => {
    mocks.claudeChat.mockResolvedValue('Good job.');
    mocks.userFindUnique.mockResolvedValue({ fullName: 'Pat', email: MEMBER.email, organizationId: 'org-a' });
    mocks.userFindMany.mockResolvedValue([{ email: 'admin@a.test' }]);
    await interviewHistoryPost(jsonRequest('/api/interview/history', validPost));

    expect(mocks.userFindUnique.mock.calls[0][0].select.organizationId).toBe(true);
    const where = mocks.userFindMany.mock.calls[0][0].where;
    expect(where).toEqual({
      deletedAt: null,
      OR: [
        { organizationId: 'org-a', profile: { is: { role: 'admin' } } },
        { profile: { is: { role: 'super_admin' } } },
      ],
    });
  });

  it('falls back to super admins only when the member org is unknown', async () => {
    mocks.claudeChat.mockResolvedValue('Good job.');
    mocks.userFindUnique.mockResolvedValue({ fullName: 'Pat', email: MEMBER.email, organizationId: null });
    mocks.userFindMany.mockResolvedValue([]);
    await interviewHistoryPost(jsonRequest('/api/interview/history', validPost));
    expect(mocks.userFindMany.mock.calls[0][0].where).toEqual({
      deletedAt: null,
      profile: { is: { role: 'super_admin' } },
    });
  });
});

describe('POST /api/member/saved-jobs (#2965)', () => {
  const JOB_ID = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    mocks.getUser.mockResolvedValue(MEMBER);
  });

  it('only finds live jobs from active employers', async () => {
    mocks.jobFindFirst.mockResolvedValue({ id: JOB_ID });
    const res = await savedJobsPost(jsonRequest('/api/member/saved-jobs', { jobId: JOB_ID }));
    expect(res.status).toBe(201);
    expect(mocks.jobFindFirst.mock.calls[0][0].where).toEqual({
      id: JOB_ID,
      status: 'live',
      AND: [ACTIVE_EMPLOYER_JOB_WHERE],
    });
    expect(mocks.jobFindUnique).not.toHaveBeenCalled();
  });

  it('404s (and saves nothing) for a draft, closed or inactive-employer job', async () => {
    mocks.jobFindFirst.mockResolvedValue(null);
    const res = await savedJobsPost(jsonRequest('/api/member/saved-jobs', { jobId: JOB_ID }));
    expect(res.status).toBe(404);
    expect(mocks.savedJobUpsert).not.toHaveBeenCalled();
  });
});
