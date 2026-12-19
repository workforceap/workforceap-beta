// @vitest-environment node
/**
 * GET /api/admin/email-crons leftover identity for the admin automation
 * cockpit. Unsigned is 401 before SQL. Non-admin is 403 before the
 * diagnostics query. Throw currently 500 `{ error: 'Internal server
 * error' }` without echoing upstream text.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  queryRaw: vi.fn(),
  loadCronEnabledStates: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  requireAdmin: h.requireAdmin,
}));

vi.mock('@/lib/cron/isCronEnabled', () => ({
  loadCronEnabledStates: h.loadCronEnabledStates,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: { $queryRaw: typeof h.queryRaw }) => unknown) =>
      fn({ $queryRaw: h.queryRaw })),
  },
}));

const { GET } = await import('@/app/api/admin/email-crons/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';

function getRequest() {
  return new Request('http://localhost/api/admin/email-crons');
}

describe('GET /api/admin/email-crons leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.queryRaw.mockResolvedValue([]);
    h.loadCronEnabledStates.mockResolvedValue(new Map());
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.queryRaw).not.toHaveBeenCalled();
  });

  it('returns 403 before the diagnostics query when requireAdmin throws', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.queryRaw).not.toHaveBeenCalled();
    expect(h.loadCronEnabledStates).not.toHaveBeenCalled();
  });

  it('returns 500 without upstream text when the diagnostics query throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.queryRaw.mockRejectedValue(new Error('db.internal:5432'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Internal server error' });
    expect(text).not.toContain('db.internal');
    spy.mockRestore();
  });
});
