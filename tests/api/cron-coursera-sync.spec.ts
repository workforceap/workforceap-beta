// @vitest-environment node
/**
 * GET/POST /api/cron/coursera-sync writes Coursera skillset snapshots for
 * eligible members. Disabled skips without a member scan. Missing skillsets
 * skip without a provider call. Per-member provider errors are counted and
 * do not abort the run.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  isCronEnabled: vi.fn(),
  fetchEligibleCourseraMembers: vi.fn(),
  resolveCourseraProgramId: vi.fn(),
  resolveCourseraSkillsetIds: vi.fn(),
  fetchCourseraLearnerSkillsetProgress: vi.fn(),
  upsert: vi.fn(),
  logCronRun: vi.fn(),
  setCronRecordsProcessed: vi.fn(),
  captureApiError: vi.fn(),
}));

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

vi.mock('@/lib/cron/withCronLogging', () => ({
  withCronLogging: (_key: string, handler: unknown) => handler,
}));

vi.mock('@/lib/cron/isCronEnabled', () => ({
  isCronEnabled: h.isCronEnabled,
}));

vi.mock('@/lib/coursera/syncMembers', () => ({
  fetchEligibleCourseraMembers: h.fetchEligibleCourseraMembers,
}));

vi.mock('@/lib/coursera/config', () => ({
  resolveCourseraProgramId: h.resolveCourseraProgramId,
  resolveCourseraSkillsetIds: h.resolveCourseraSkillsetIds,
}));

vi.mock('@/lib/coursera/client', () => ({
  fetchCourseraLearnerSkillsetProgress: h.fetchCourseraLearnerSkillsetProgress,
}));

vi.mock('@/lib/admin/logCronRun', () => ({
  logCronRun: h.logCronRun,
}));

vi.mock('@/lib/cron/cronExecution', () => ({
  setCronRecordsProcessed: h.setCronRecordsProcessed,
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
    courseraSkillsetProgress: { upsert: h.upsert },
  },
}));

const { GET } = await import('@/app/api/cron/coursera-sync/route');

const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440001';
const MEMBER = { id: MEMBER_ID, email: 'pat@example.test', enrolledProgram: 'it-support' };

function request() {
  return new Request('http://localhost/api/cron/coursera-sync');
}

describe('GET /api/cron/coursera-sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.isCronEnabled.mockResolvedValue(true);
    h.fetchEligibleCourseraMembers.mockResolvedValue([MEMBER]);
    h.resolveCourseraProgramId.mockReturnValue('program-1');
    h.resolveCourseraSkillsetIds.mockReturnValue(['skillset-a']);
    h.fetchCourseraLearnerSkillsetProgress.mockResolvedValue({
      elements: [{ skillsetId: 'skillset-a', skillsetName: 'IT Support', progressPercent: 40 }],
    });
    h.upsert.mockResolvedValue({});
    h.logCronRun.mockResolvedValue(undefined);
    h.setCronRecordsProcessed.mockResolvedValue(undefined);
  });

  it('skips without a member scan when the cron is disabled', async () => {
    h.isCronEnabled.mockResolvedValue(false);
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, skipped: 'disabled', members: 0 });
    expect(h.isCronEnabled).toHaveBeenCalledWith('cron_coursera_sync');
    expect(h.fetchEligibleCourseraMembers).not.toHaveBeenCalled();
    expect(h.fetchCourseraLearnerSkillsetProgress).not.toHaveBeenCalled();
    expect(h.logCronRun).toHaveBeenCalledWith(
      'cron_coursera_sync',
      { skipped: true, reason: 'disabled' },
      'ok',
    );
    expect(h.setCronRecordsProcessed).not.toHaveBeenCalled();
  });

  it('skips without a provider call when no program has skillsets', async () => {
    h.resolveCourseraSkillsetIds.mockReturnValue([]);
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, skipped: 'no_skillsets_configured', members: 0 });
    expect(h.fetchEligibleCourseraMembers).toHaveBeenCalledTimes(1);
    expect(h.fetchCourseraLearnerSkillsetProgress).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.setCronRecordsProcessed).not.toHaveBeenCalled();
  });

  it('upserts skillset progress for an eligible member', async () => {
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, processed: 1, withProgress: 1, errors: 0, skipped: 0 });
    expect(h.fetchCourseraLearnerSkillsetProgress).toHaveBeenCalledWith({
      programId: 'program-1',
      externalUserId: MEMBER_ID,
      email: 'pat@example.test',
      skillsetIds: ['skillset-a'],
    });
    expect(h.upsert).toHaveBeenCalledWith({
      where: { userId_skillsetId: { userId: MEMBER_ID, skillsetId: 'skillset-a' } },
      create: expect.objectContaining({
        userId: MEMBER_ID,
        skillsetId: 'skillset-a',
        skillsetName: 'IT Support',
        progressPct: 40,
        programId: 'program-1',
        programSlug: 'it-support',
      }),
      update: expect.objectContaining({
        skillsetName: 'IT Support',
        progressPct: 40,
        programId: 'program-1',
        programSlug: 'it-support',
      }),
    });
    expect(h.setCronRecordsProcessed).toHaveBeenCalledWith(1);
    expect(h.logCronRun).toHaveBeenCalledWith(
      'cron_coursera_sync',
      expect.objectContaining({ ok: true, processed: 1, errors: 0 }),
      'ok',
    );
  });

  it('counts a member as skipped when the program has no Coursera ids', async () => {
    h.resolveCourseraProgramId.mockReturnValue(null);
    h.resolveCourseraSkillsetIds.mockImplementation((slug: string | null) => (slug ? ['skillset-a'] : []));
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, processed: 1, skipped: 1, errors: 0, withProgress: 0 });
    expect(h.fetchCourseraLearnerSkillsetProgress).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('counts per-member provider errors and still finishes the run', async () => {
    h.fetchCourseraLearnerSkillsetProgress.mockRejectedValue(new Error('Coursera 500'));
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, processed: 1, errors: 1, skipped: 0, withProgress: 0 });
    expect(h.captureApiError).toHaveBeenCalledWith(expect.any(Error), {
      route: 'cron/coursera-sync',
      extra: { userId: MEMBER_ID, programId: 'program-1' },
    });
    expect(h.upsert).not.toHaveBeenCalled();
    expect(h.logCronRun).toHaveBeenCalledWith(
      'cron_coursera_sync',
      expect.objectContaining({ ok: true, processed: 1, errors: 1 }),
      'error',
    );
  });
});
