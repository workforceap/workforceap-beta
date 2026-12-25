// @vitest-environment node
/**
 * Sec Pack 2B — user-supplied links must be http(s), and the Web Push
 * endpoint the server POSTs to must be a public https URL
 * (#2953, #2956, #2961, #2965, #2970).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  getEmployerForUser: vi.fn(),
  pushUpsert: vi.fn(),
  jobAppCreate: vi.fn(),
  jobAppFindFirst: vi.fn(),
  jobAppUpdate: vi.fn(),
  employerFindUnique: vi.fn(),
  jobCreate: vi.fn(),
  jobFindFirst: vi.fn(),
  jobUpdate: vi.fn(),
  hiringIntentCreate: vi.fn(),
  messageCreate: vi.fn(),
  userUpdate: vi.fn(),
  profileUpsert: vi.fn(),
  mentorFindUnique: vi.fn(),
  mentorCreate: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/auth/roles', () => ({ getEmployerForUser: mocks.getEmployerForUser }));
vi.mock('@/lib/push/sendWebPush', () => ({ isWebPushConfigured: () => true }));
vi.mock('@/lib/auth/ensureUser', () => ({ ensureUserInDb: vi.fn(async () => undefined) }));
vi.mock('@/lib/events/track', () => ({ trackEvent: vi.fn(async () => undefined) }));
vi.mock('@/lib/member/points', () => ({ awardPoints: vi.fn(async () => undefined) }));
vi.mock('@/lib/member/applicationStatusEvent', () => ({ recordApplicationStatusChange: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit', () => ({ auditLog: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: vi.fn(async () => undefined) }));
vi.mock('@/lib/email', () => ({ sendJobSubmittedEmail: vi.fn(async () => undefined) }));
vi.mock('@/lib/employer/jobCreate', () => ({
  buildEmployerJobCreateData: vi.fn((_orgId: string, _empId: string, data: unknown) => data),
  getRouteErrorDetails: vi.fn((err: unknown) => ({ message: err instanceof Error ? err.message : 'err', code: undefined })),
}));
vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn(async (_orgId: string, fn: (db: unknown) => unknown) => fn({})),
}));
vi.mock('@/lib/jobs/listingCache', () => ({ invalidateJobListings: vi.fn(async () => undefined) }));
vi.mock('@/lib/portal/workflowEvents', () => ({ recordEmployerWorkflowEvent: vi.fn(async () => undefined) }));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: vi.fn() }));
vi.mock('@/lib/messages/counselorThread', () => ({
  getOrCreateMemberCounselorThread: vi.fn(async () => ({ id: 'thread-1' })),
}));
vi.mock('@/lib/member/applicationAiFeedback', () => ({
  findRecentAiToolsForApplicationFeedback: vi.fn(async () => []),
}));
vi.mock('@/lib/member/getMemberState', () => ({ invalidateMemberState: vi.fn(async () => undefined) }));
vi.mock('@/lib/db/prisma', () => {
  const client = {
    pushSubscription: { upsert: mocks.pushUpsert },
    jobApplication: { create: mocks.jobAppCreate, findFirst: mocks.jobAppFindFirst, update: mocks.jobAppUpdate },
    employer: { findUnique: mocks.employerFindUnique },
    job: { create: mocks.jobCreate, findFirst: mocks.jobFindFirst, update: mocks.jobUpdate },
    employerHiringIntent: { create: mocks.hiringIntentCreate },
    message: { create: mocks.messageCreate },
    user: { update: mocks.userUpdate },
    profile: { upsert: mocks.profileUpsert },
    mentor: { findUnique: mocks.mentorFindUnique, create: mocks.mentorCreate },
  };
  return {
    prisma: { ...client, $transaction: async (fn: (tx: typeof client) => unknown) => fn(client) },
  };
});

import { isHttpOrHttpsUrl, isPublicHttpsUrl } from '@/lib/validation/safeHttpUrl';
import { POST as pushSubscribe } from '@/app/api/push/subscribe/route';
import { POST as logExternal } from '@/app/api/member/job-applications/log-external/route';
import { POST as createApplication } from '@/app/api/member/applications/route';
import { PATCH as patchApplication } from '@/app/api/member/applications/[id]/route';
import { PATCH as patchDashboardProfile } from '@/app/api/member/dashboard-profile/route';
import { POST as applyAsMentor } from '@/app/api/mentors/apply/route';
import { POST as createEmployerJob } from '@/app/api/employer/jobs/route';
import { PATCH as patchEmployerJob } from '@/app/api/employer/jobs/[id]/route';
import { POST as createHiringIntent } from '@/app/api/employer/hiring-intents/route';

const MEMBER = { id: 'member-1', email: 'member@example.test' };
const DANGEROUS = [
  'javascript:alert(1)',
  'JavaScript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  'file:///etc/passwd',
  'https://user:pass@example.com/',
];

function jsonRequest(url: string, body: unknown, method = 'POST') {
  return new Request(`http://localhost${url}`, {
    method,
    headers: { 'content-type': 'application/json', 'user-agent': 'vitest' },
    body: JSON.stringify(body),
  }) as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getUser.mockResolvedValue(MEMBER);
  mocks.getEmployerForUser.mockResolvedValue({ employerId: 'emp-1', employer: { status: 'approved' } });
  mocks.jobAppCreate.mockResolvedValue({ id: 'app-1' });
  mocks.jobAppFindFirst.mockResolvedValue({ id: 'app-1', userId: MEMBER.id, status: 'SAVED' });
  mocks.jobAppUpdate.mockResolvedValue({ id: 'app-1', status: 'SAVED' });
  mocks.employerFindUnique.mockResolvedValue({ companyName: 'Acme', contactEmail: 'hr@acme.example', organizationId: 'org-1' });
  mocks.jobCreate.mockResolvedValue({ id: 'job-1', title: 'Tech', status: 'draft' });
  mocks.jobFindFirst.mockResolvedValue({ id: 'job-1', employerId: 'emp-1', title: 'Tech', status: 'draft' });
  mocks.jobUpdate.mockResolvedValue({ id: 'job-1', title: 'Tech', status: 'draft' });
  mocks.hiringIntentCreate.mockResolvedValue({ id: 'intent-1' });
  mocks.mentorFindUnique.mockResolvedValue(null);
  mocks.mentorCreate.mockResolvedValue({ id: 'mentor-1' });
});

describe('isHttpOrHttpsUrl', () => {
  it.each(DANGEROUS)('rejects %s', (value) => {
    expect(isHttpOrHttpsUrl(value)).toBe(false);
  });
  it.each(['https://www.linkedin.com/in/pat', 'http://jobs.example.com/apply?id=1', '  https://example.com  '])(
    'accepts %s',
    (value) => {
      expect(isHttpOrHttpsUrl(value)).toBe(true);
    },
  );
  it('rejects empty and relative values', () => {
    expect(isHttpOrHttpsUrl('')).toBe(false);
    expect(isHttpOrHttpsUrl('linkedin.com/in/pat')).toBe(false);
  });
});

describe('isPublicHttpsUrl', () => {
  it.each([
    'javascript:alert(1)',
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://169.254.169.254/latest/meta-data/',
    'https://127.0.0.1/push',
    'https://10.0.0.5/push',
    'https://localhost/push',
    'https://[::1]/push',
  ])('rejects %s', (value) => {
    expect(isPublicHttpsUrl(value)).toBe(false);
  });
  it('accepts a real push service endpoint', () => {
    expect(isPublicHttpsUrl('https://fcm.googleapis.com/fcm/send/abc123')).toBe(true);
  });
});

describe('POST /api/push/subscribe (#2956)', () => {
  const keys = { p256dh: 'p'.repeat(20), auth: 'a'.repeat(10) };

  it.each([
    'javascript:alert(1)',
    'http://169.254.169.254/latest/meta-data/',
    'http://localhost:3000/hook',
    'https://192.168.1.10/hook',
    'http://updates.push.services.mozilla.com/wpush/v2/x',
  ])('400s and stores nothing for endpoint %s', async (endpoint) => {
    const res = await pushSubscribe(jsonRequest('/api/push/subscribe', { endpoint, keys }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid subscription payload' });
    expect(mocks.pushUpsert).not.toHaveBeenCalled();
  });

  it('keeps the same-browser rebind upsert for a public https endpoint', async () => {
    const endpoint = 'https://fcm.googleapis.com/fcm/send/abc123';
    const res = await pushSubscribe(jsonRequest('/api/push/subscribe', { endpoint, keys }));
    expect(res.status).toBe(200);
    const args = mocks.pushUpsert.mock.calls[0][0];
    expect(args.where).toEqual({ endpoint });
    expect(args.update).toEqual({ userId: MEMBER.id, p256dh: keys.p256dh, auth: keys.auth });
  });
});

describe('POST /api/member/job-applications/log-external (#2953)', () => {
  const base = { company: 'Acme', role: 'Tech', source: 'INDEED' };

  it.each(DANGEROUS)('400s for url %s and never stores or messages it', async (url) => {
    const res = await logExternal(jsonRequest('/api/member/job-applications/log-external', { ...base, url }));
    expect(res.status).toBe(400);
    expect(mocks.jobAppCreate).not.toHaveBeenCalled();
    expect(mocks.messageCreate).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, null],
    ['', null],
    ['https://indeed.com/job/1', 'https://indeed.com/job/1'],
  ])('accepts url %s', async (url, stored) => {
    const res = await logExternal(jsonRequest('/api/member/job-applications/log-external', { ...base, url }));
    expect(res.status).toBe(200);
    expect(mocks.jobAppCreate.mock.calls[0][0].data.url).toBe(stored);
  });
});

describe('POST /api/member/applications (#2965)', () => {
  const base = { company: 'Acme', role: 'Tech' };

  it.each(DANGEROUS)('400s for url %s', async (url) => {
    const res = await createApplication(jsonRequest('/api/member/applications', { ...base, url }));
    expect(res.status).toBe(400);
    expect(mocks.jobAppCreate).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, null],
    [null, null],
    ['', null],
    ['https://acme.example/careers/1', 'https://acme.example/careers/1'],
  ])('accepts url %s', async (url, stored) => {
    const res = await createApplication(jsonRequest('/api/member/applications', { ...base, url }));
    expect(res.status).toBe(200);
    expect(mocks.jobAppCreate.mock.calls[0][0].data.url).toBe(stored);
  });
});

describe('PATCH /api/member/dashboard-profile (#2961)', () => {
  const base = {
    firstName: 'Pat',
    lastName: 'Jones',
    phone: null,
    address: null,
    linkedin: null,
    bio: null,
  };

  it.each(DANGEROUS)('400s for linkedin %s', async (linkedin) => {
    const res = await patchDashboardProfile(jsonRequest('/api/member/dashboard-profile', { ...base, linkedin }, 'PATCH'));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Provide a valid LinkedIn profile URL' });
    expect(mocks.profileUpsert).not.toHaveBeenCalled();
  });

  it.each([
    [null, null],
    ['', null],
    ['https://www.linkedin.com/in/pat', 'https://www.linkedin.com/in/pat'],
  ])('accepts linkedin %s', async (linkedin, stored) => {
    const res = await patchDashboardProfile(jsonRequest('/api/member/dashboard-profile', { ...base, linkedin }, 'PATCH'));
    expect(res.status).toBe(200);
    expect(mocks.profileUpsert.mock.calls[0][0].update.profileLinkedin).toBe(stored);
  });
});

describe('POST /api/mentors/apply (#2970)', () => {
  const base = { fullName: 'Pat Mentor', title: 'Engineer', company: 'Acme', industry: 'Tech', bio: 'I mentor.' };

  it('answers 401 before validating the body when signed out', async () => {
    mocks.getUser.mockResolvedValue(null);
    const res = await applyAsMentor(jsonRequest('/api/mentors/apply', { fullName: 1 }));
    expect(res.status).toBe(401);
  });

  it.each(DANGEROUS)('400s for linkedinUrl %s', async (linkedinUrl) => {
    const res = await applyAsMentor(jsonRequest('/api/mentors/apply', { ...base, linkedinUrl }));
    expect(res.status).toBe(400);
    expect(mocks.mentorCreate).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, null],
    [null, null],
    ['', null],
    ['https://www.linkedin.com/in/pat', 'https://www.linkedin.com/in/pat'],
  ])('accepts linkedinUrl %s', async (linkedinUrl, stored) => {
    const res = await applyAsMentor(jsonRequest('/api/mentors/apply', { ...base, linkedinUrl }));
    expect(res.status).toBe(200);
    expect(mocks.mentorCreate.mock.calls[0][0].data.linkedinUrl).toBe(stored);
  });
});

describe('PATCH /api/member/applications/[id] url safety', () => {
  const ctx = { params: Promise.resolve({ id: 'app-1' }) };

  it.each(DANGEROUS)('400s for url %s', async (url) => {
    const res = await patchApplication(jsonRequest('/api/member/applications/app-1', { url }, 'PATCH'), ctx);
    expect(res.status).toBe(400);
    expect(mocks.jobAppUpdate).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, undefined],
    [null, null],
    ['', null],
    ['https://acme.example/careers/1', 'https://acme.example/careers/1'],
  ])('accepts url %s', async (url, stored) => {
    const res = await patchApplication(jsonRequest('/api/member/applications/app-1', { url }, 'PATCH'), ctx);
    expect(res.status).toBe(200);
    expect(mocks.jobAppUpdate.mock.calls[0][0].data.url).toBe(stored);
  });
});

describe('POST /api/employer/jobs sourceUrl safety', () => {
  const base = { title: 'Tech', description: 'Support role', status: 'draft' };

  it.each(DANGEROUS)('400s for sourceUrl %s', async (sourceUrl) => {
    const res = await createEmployerJob(jsonRequest('/api/employer/jobs', { ...base, sourceUrl }));
    expect(res.status).toBe(400);
    expect(mocks.jobCreate).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, undefined],
    [null, null],
    ['https://acme.example/jobs/1', 'https://acme.example/jobs/1'],
  ])('accepts sourceUrl %s', async (sourceUrl, stored) => {
    const res = await createEmployerJob(jsonRequest('/api/employer/jobs', { ...base, sourceUrl }));
    expect(res.status).toBe(201);
    expect(mocks.jobCreate.mock.calls[0][0].data.sourceUrl).toBe(stored);
  });
});

describe('PATCH /api/employer/jobs/[id] sourceUrl safety', () => {
  const ctx = { params: Promise.resolve({ id: 'job-1' }) };

  it.each(DANGEROUS)('400s for sourceUrl %s', async (sourceUrl) => {
    const res = await patchEmployerJob(jsonRequest('/api/employer/jobs/job-1', { sourceUrl }, 'PATCH'), ctx);
    expect(res.status).toBe(400);
    expect(mocks.jobUpdate).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, undefined],
    [null, null],
    ['https://acme.example/jobs/1', 'https://acme.example/jobs/1'],
  ])('accepts sourceUrl %s', async (sourceUrl, stored) => {
    const res = await patchEmployerJob(jsonRequest('/api/employer/jobs/job-1', { sourceUrl }, 'PATCH'), ctx);
    expect(res.status).toBe(200);
    expect(mocks.jobUpdate.mock.calls[0][0].data.sourceUrl).toBe(stored);
  });
});

describe('POST /api/employer/hiring-intents mouUrl safety', () => {
  const base = { programSlug: 'it-support', seatCount: 5 };

  it.each(DANGEROUS)('400s for mouUrl %s', async (mouUrl) => {
    const res = await createHiringIntent(jsonRequest('/api/employer/hiring-intents', { ...base, mouUrl }));
    expect(res.status).toBe(400);
    expect(mocks.hiringIntentCreate).not.toHaveBeenCalled();
  });

  it.each([
    [undefined, null],
    [null, null],
    ['', null],
    ['https://acme.example/mou.pdf', 'https://acme.example/mou.pdf'],
  ])('accepts mouUrl %s', async (mouUrl, stored) => {
    const res = await createHiringIntent(jsonRequest('/api/employer/hiring-intents', { ...base, mouUrl }));
    expect(res.status).toBe(200);
    expect(mocks.hiringIntentCreate.mock.calls[0][0].data.mouUrl).toBe(stored);
  });
});
