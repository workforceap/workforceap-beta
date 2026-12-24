// @vitest-environment node
/**
 * GET/POST /api/cron/milestone-cascade-draft drafts pending cascades in
 * batches of 25. GET/POST /api/cron/milestone-cascade-expire ages out
 * awaiting_approval rows. Both persist an ok cron log from the tick result.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  runDraftTick: vi.fn(),
  expireStaleCascades: vi.fn(),
  logCronRun: vi.fn(),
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

vi.mock('@/lib/cron/withCronLogging', () => ({
  withCronLogging: vi.fn((_key: string, handler: (req: Request) => Promise<Response>) => handler),
}));

vi.mock('@/lib/admin/logCronRun', () => ({
  logCronRun: h.logCronRun,
}));

vi.mock('@/lib/milestoneCascade/runDraftTick', () => ({
  runMilestoneCascadeDraftTick: h.runDraftTick,
}));

vi.mock('@/lib/milestoneCascade/expireStaleCascades', () => ({
  expireStaleCascades: h.expireStaleCascades,
}));

const { GET: draftGet, POST: draftPost } = await import('@/app/api/cron/milestone-cascade-draft/route');
const { GET: expireGet, POST: expirePost } = await import('@/app/api/cron/milestone-cascade-expire/route');

const DRAFT_RESULT = {
  candidates: 3,
  drafted: 2,
  failedRetryable: 1,
  failedTerminal: 0,
};

function request(path: string, method = 'GET') {
  return new Request(`http://localhost${path}`, { method });
}

describe('GET/POST /api/cron/milestone-cascade-draft', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.runDraftTick.mockResolvedValue(DRAFT_RESULT);
    h.logCronRun.mockResolvedValue(undefined);
  });

  it('drafts a batch of 25 and logs ok', async () => {
    const res = await draftGet(request('/api/cron/milestone-cascade-draft') as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(DRAFT_RESULT);
    expect(h.runDraftTick).toHaveBeenCalledWith({ batchSize: 25 });
    expect(h.logCronRun).toHaveBeenCalledWith(
      'milestone_cascade_draft',
      {
        candidates: 3,
        drafted: 2,
        failedRetryable: 1,
        failedTerminal: 0,
      },
      'ok',
    );
  });

  it('uses the same tick on POST', async () => {
    const res = await draftPost(request('/api/cron/milestone-cascade-draft', 'POST') as never);
    expect(res.status).toBe(200);
    expect(h.runDraftTick).toHaveBeenCalledWith({ batchSize: 25 });
  });
});

describe('GET/POST /api/cron/milestone-cascade-expire', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.expireStaleCascades.mockResolvedValue({ expired: 4 });
    h.logCronRun.mockResolvedValue(undefined);
  });

  it('expires stale cascades and logs ok', async () => {
    const res = await expireGet(request('/api/cron/milestone-cascade-expire') as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ expired: 4 });
    expect(h.expireStaleCascades).toHaveBeenCalledTimes(1);
    expect(h.logCronRun).toHaveBeenCalledWith('milestone_cascade_expire', { expired: 4 }, 'ok');
  });

  it('uses the same expire tick on POST', async () => {
    const res = await expirePost(request('/api/cron/milestone-cascade-expire', 'POST') as never);
    expect(res.status).toBe(200);
    expect(h.expireStaleCascades).toHaveBeenCalledTimes(1);
  });
});
