// @vitest-environment node
/**
 * GET /api/admin/crons lists cron executions. Unsigned and non-admin currently
 * share 401 Unauthorized (pinned). pageSize is clamped to 1–100 before the
 * query; a throw is a generic 500.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  fetchCrons: vi.fn(),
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
  isAdmin: h.isAdmin,
}));

vi.mock('@/app/api/admin/crons/_cronsQuery', () => ({
  fetchCrons: h.fetchCrons,
}));

const { GET } = await import('@/app/api/admin/crons/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const PAGE = {
  executions: [{ id: 'run-1', jobName: 'weekly_recap', status: 'ok' }],
  pagination: { page: 1, pageSize: 25, total: 1, totalPages: 1 },
};

function request(query = '') {
  return new Request(`http://localhost/api/admin/crons${query}`);
}

describe('GET /api/admin/crons', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.isAdmin.mockResolvedValue(true);
    h.fetchCrons.mockResolvedValue(PAGE);
  });

  it('returns 401 before the query when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(request() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.fetchCrons).not.toHaveBeenCalled();
  });

  it('currently returns 401 Unauthorized for a signed-in non-admin (pinned)', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await GET(request() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).toHaveBeenCalledWith(USER_ID);
    expect(h.fetchCrons).not.toHaveBeenCalled();
  });

  it('defaults to page 1 and pageSize 25', async () => {
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(PAGE);
    expect(h.fetchCrons).toHaveBeenCalledWith({
      jobName: undefined,
      status: undefined,
      dateFrom: undefined,
      dateTo: undefined,
      page: 1,
      pageSize: 25,
    });
  });

  it('clamps pageSize to 100 and page to at least 1', async () => {
    const res = await GET(request('?page=0&pageSize=500&jobName=recap&status=ok') as never);
    expect(res.status).toBe(200);
    expect(h.fetchCrons).toHaveBeenCalledWith({
      jobName: 'recap',
      status: 'ok',
      dateFrom: undefined,
      dateTo: undefined,
      page: 1,
      pageSize: 100,
    });
  });

  it('treats a non-numeric pageSize as 25', async () => {
    const res = await GET(request('?pageSize=abc') as never);
    expect(res.status).toBe(200);
    expect(h.fetchCrons).toHaveBeenCalledWith(
      expect.objectContaining({ page: 1, pageSize: 25 }),
    );
  });

  it('returns 500 Failed to load cron executions when the query throws', async () => {
    h.fetchCrons.mockRejectedValue(new Error('db down'));
    const res = await GET(request() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to load cron executions' });
  });
});
