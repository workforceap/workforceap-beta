// @vitest-environment node
/**
 * Sec Pack 2B — input bounds and error-echo hygiene on member routes
 * (#2953, #2956, #2961).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  jobAppFindFirst: vi.fn(),
  jobAppUpdate: vi.fn(),
  aiToolFindMany: vi.fn(),
  getActorOrganizationId: vi.fn(),
  withTenantScope: vi.fn(),
  listMappings: vi.fn(),
  syncUserFromB4B: vi.fn(),
  markUserAutoSynced: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  resolveActOnBehalf: vi.fn(),
  prefillGapAnalyzer: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/auth/ensureUser', () => ({ ensureUserInDb: vi.fn(async () => undefined) }));
vi.mock('@/lib/events/track', () => ({ trackEvent: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit', () => ({ auditLog: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: vi.fn(async () => undefined) }));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: vi.fn() }));
vi.mock('@/lib/tenant/organization', () => ({ getActorOrganizationId: mocks.getActorOrganizationId }));
vi.mock('@/lib/tenant/withTenantScope', () => ({ withTenantScope: mocks.withTenantScope }));
vi.mock('@/lib/xapi/mappings', () => ({ listCourseraIdentityMappingsForUser: mocks.listMappings }));
vi.mock('@/lib/coursera/syncUserFromB4B', () => ({
  syncUserFromB4B: mocks.syncUserFromB4B,
  markUserAutoSynced: mocks.markUserAutoSynced,
}));
vi.mock('@/lib/rate-limit', () => ({ checkAIToolRateLimit: mocks.checkAIToolRateLimit }));
vi.mock('@/lib/ai/groq', () => ({ chatCompletion: mocks.chatCompletion }));
vi.mock('@/lib/ai/aiUnavailableResponse', () => ({ ifAiUnconfigured: () => null }));
vi.mock('@/lib/ai/saveResult', () => ({ saveAIToolResult: vi.fn(async () => undefined) }));
vi.mock('@/lib/auth/actAsSubject', () => ({ resolveActOnBehalf: mocks.resolveActOnBehalf }));
vi.mock('@/lib/ai/postProcess', () => ({ cleanLongFormPlainText: (s: string) => s }));
vi.mock('@/lib/ai/prefillFromMemberState', () => ({
  prefillGapAnalyzer: mocks.prefillGapAnalyzer,
  honestNoResumeError: () => ({ error: 'No resume on file', status: 400 }),
}));
vi.mock('@/lib/ai/coachContextBlock', () => ({ loadCoachContextBlock: vi.fn(async () => '') }));
vi.mock('@/lib/db/prisma', () => {
  const client = {
    jobApplication: { findFirst: mocks.jobAppFindFirst, update: mocks.jobAppUpdate },
    aIToolResult: { findMany: mocks.aiToolFindMany },
  };
  return {
    prisma: { ...client, $transaction: async (fn: (tx: typeof client) => unknown) => fn(client) },
  };
});

import { PATCH as patchJobApplication } from '@/app/api/member/job-applications/[id]/route';
import { POST as autoSync } from '@/app/api/member/coursera/auto-sync/route';
import { GET as aiHistory } from '@/app/api/member/ai-history/route';
import { POST as gapAnalyzer } from '@/app/api/ai/gap-analyzer/route';
import { gapAnalyzerSchema } from '@/lib/validation/gapAnalyzer';

const MEMBER = { id: 'member-1', email: 'member@example.test' };
const params = { params: Promise.resolve({ id: 'app-1' }) };

function rawRequest(url: string, body: string, method = 'POST') {
  return new Request(`http://localhost${url}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body,
  }) as any;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getUser.mockResolvedValue(MEMBER);
  mocks.jobAppFindFirst.mockResolvedValue({ id: 'app-1', status: 'APPLIED' });
  mocks.jobAppUpdate.mockResolvedValue({ id: 'app-1' });
  mocks.aiToolFindMany.mockResolvedValue([]);
  mocks.checkAIToolRateLimit.mockResolvedValue({ success: true });
  mocks.resolveActOnBehalf.mockResolvedValue({ ok: true, subjectUserId: MEMBER.id });
  mocks.chatCompletion.mockResolvedValue('No significant employment gaps detected.');
});

describe('PATCH /api/member/job-applications/[id] (#2953)', () => {
  it.each(['{bad', 'null', '[]', '"text"'])('400s for body %s without touching the row', async (body) => {
    const res = await patchJobApplication(rawRequest('/api/member/job-applications/app-1', body, 'PATCH'), params);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(mocks.jobAppFindFirst).not.toHaveBeenCalled();
    expect(mocks.jobAppUpdate).not.toHaveBeenCalled();
  });

  it.each(['MONSTER', 'indeed', '', 42])('400s for source %s', async (source) => {
    const res = await patchJobApplication(
      rawRequest('/api/member/job-applications/app-1', JSON.stringify({ source }), 'PATCH'),
      params,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid source' });
    expect(mocks.jobAppUpdate).not.toHaveBeenCalled();
  });

  it.each([
    ['appliedAt', 'not-a-date'],
    ['nextInterviewDate', '2026-13-45'],
    ['appliedAt', 12345],
  ])('400s for %s=%s', async (field, value) => {
    const res = await patchJobApplication(
      rawRequest('/api/member/job-applications/app-1', JSON.stringify({ [field]: value }), 'PATCH'),
      params,
    );
    expect(res.status).toBe(400);
    expect(mocks.jobAppUpdate).not.toHaveBeenCalled();
  });

  it('still saves a valid source and applied date', async () => {
    const res = await patchJobApplication(
      rawRequest('/api/member/job-applications/app-1', JSON.stringify({ source: 'LINKEDIN', appliedAt: '2026-11-02' }), 'PATCH'),
      params,
    );
    expect(res.status).toBe(200);
    const data = mocks.jobAppUpdate.mock.calls[0][0].data;
    expect(data.source).toBe('LINKEDIN');
    expect(data.appliedAt).toEqual(new Date('2026-11-02'));
  });

  it('still clears appliedAt with null', async () => {
    const res = await patchJobApplication(
      rawRequest('/api/member/job-applications/app-1', JSON.stringify({ appliedAt: null }), 'PATCH'),
      params,
    );
    expect(res.status).toBe(200);
    expect(mocks.jobAppUpdate.mock.calls[0][0].data.appliedAt).toBeNull();
  });
});

describe('POST /api/member/coursera/auto-sync (#2953)', () => {
  it('returns a generic 502 message instead of the upstream error text', async () => {
    mocks.getActorOrganizationId.mockResolvedValue('org-a');
    mocks.withTenantScope.mockResolvedValue({
      id: MEMBER.id,
      email: MEMBER.email,
      enrolledProgram: null,
      lastCourseraAutoSyncAt: null,
      organizationId: 'org-a',
      _count: { courseProgress: 0 },
    });
    mocks.listMappings.mockResolvedValue([]);
    mocks.syncUserFromB4B.mockRejectedValue(new Error('B4B 500: token=secret-abc host=10.0.0.7'));
    mocks.markUserAutoSynced.mockResolvedValue(undefined);

    const res = await autoSync(new Request('http://localhost/api/member/coursera/auto-sync', { method: 'POST' }) as any);
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body).toEqual({ ok: false, didSync: false, message: 'Auto-sync failed' });
    expect(mocks.markUserAutoSynced).toHaveBeenCalledWith({ userId: MEMBER.id, orgId: 'org-a' });
  });
});

describe('GET /api/member/ai-history (#2956)', () => {
  it.each([
    ['-5', 50],
    ['0', 50],
    ['abc', 50],
    ['7', 7],
    ['1000', 100],
  ])('clamps limit=%s to take=%d', async (raw, take) => {
    const res = await aiHistory(new Request(`http://localhost/api/member/ai-history?limit=${raw}`) as any);
    expect(res.status).toBe(200);
    expect(mocks.aiToolFindMany.mock.calls[0][0].take).toBe(take);
  });

  it.each(['bogus', 'constructor', 'toString', '__proto__'])('400s for unknown tool=%s', async (tool) => {
    const res = await aiHistory(new Request(`http://localhost/api/member/ai-history?tool=${tool}`) as any);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid tool filter' });
    expect(mocks.aiToolFindMany).not.toHaveBeenCalled();
  });

  it('filters by a known tool and allows no filter', async () => {
    await aiHistory(new Request('http://localhost/api/member/ai-history?tool=gap_analyzer') as any);
    expect(mocks.aiToolFindMany.mock.calls[0][0].where).toEqual({ userId: MEMBER.id, toolType: 'gap_analyzer' });
    await aiHistory(new Request('http://localhost/api/member/ai-history?tool=') as any);
    expect(mocks.aiToolFindMany.mock.calls[1][0].where).toEqual({ userId: MEMBER.id });
  });
});

describe('POST /api/ai/gap-analyzer (#2961)', () => {
  const resume = 'Help desk technician 2019-2022. Retail associate 2023-2025. '.repeat(3);

  it.each([[{}], [{ prefill: false }], [{ resume: '   ' }]])('400s for %j without calling the model', async (body) => {
    const res = await gapAnalyzer(rawRequest('/api/ai/gap-analyzer', JSON.stringify(body)));
    expect(res.status).toBe(400);
    expect(mocks.chatCompletion).not.toHaveBeenCalled();
  });

  it('schema refuses a missing resume unless prefill is on', () => {
    expect(gapAnalyzerSchema.safeParse({}).success).toBe(false);
    expect(gapAnalyzerSchema.safeParse({ prefill: true }).success).toBe(true);
    expect(gapAnalyzerSchema.safeParse({ resume }).success).toBe(true);
  });

  it('never sends "undefined" to the model and still analyzes a real resume', async () => {
    const res = await gapAnalyzer(rawRequest('/api/ai/gap-analyzer', JSON.stringify({ resume })));
    expect(res.status).toBe(200);
    const userPrompt = mocks.chatCompletion.mock.calls[0][0][1].content as string;
    expect(userPrompt).not.toContain('undefined');
    expect(userPrompt).toContain('Help desk technician');
  });

  it('uses the prefilled resume when prefill is on', async () => {
    mocks.prefillGapAnalyzer.mockResolvedValue({ resume });
    const res = await gapAnalyzer(rawRequest('/api/ai/gap-analyzer', JSON.stringify({ prefill: true })));
    expect(res.status).toBe(200);
    expect(mocks.chatCompletion).toHaveBeenCalledTimes(1);
  });
});
