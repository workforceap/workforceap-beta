// @vitest-environment node
/**
 * #2939: GET /api/admin/crons/summary answered a signed-in non-admin with
 * 401. Unsigned stays 401; non-admin is 403.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ getUser: vi.fn(), isAdmin: vi.fn(), fetchCronSummary: vi.fn() }));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/auth/roles', () => ({ isAdmin: mocks.isAdmin }));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/app/api/admin/crons/summary/_cronSummary', () => ({ fetchCronSummary: mocks.fetchCronSummary }));

import { GET } from '@/app/api/admin/crons/summary/route';

const call = () => (GET as unknown as () => Promise<Response>)();

const summary = {
  summary: { totalJobs: 2, currentlyRunning: 0, failedLast24h: 1, successRate24h: 50, successRate7d: 90, avgDurationMs: 120 },
  lastRunPerJob: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.getUser.mockResolvedValue({ id: 'admin-1' });
  mocks.isAdmin.mockResolvedValue(true);
  mocks.fetchCronSummary.mockResolvedValue(summary);
});

describe('GET /api/admin/crons/summary', () => {
  it('returns 401 when signed out', async () => {
    mocks.getUser.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(mocks.fetchCronSummary).not.toHaveBeenCalled();
  });

  it('returns 403 (not 401) for a signed-in non-admin', async () => {
    mocks.isAdmin.mockResolvedValue(false);
    const res = await call();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(mocks.isAdmin).toHaveBeenCalledWith('admin-1');
    expect(mocks.fetchCronSummary).not.toHaveBeenCalled();
  });

  it('returns the summary for an admin', async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(summary);
  });

  it('returns a generic 500 when the summary query fails', async () => {
    mocks.fetchCronSummary.mockRejectedValue(new Error('UPSTREAM_SECRET_DB_TOKEN_5432'));
    const res = await call();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('UPSTREAM_SECRET_DB_TOKEN_5432');
    expect(JSON.parse(text)).toEqual({ error: 'Failed to load cron summary' });
  });
});
