// @vitest-environment node
/**
 * POST /api/admin/onet/sync pulls O*NET occupations. Unsigned is 401.
 * Non-admin is 403 before parse. Invalid JSON / over-50 codes / missing
 * target is 400. allMapped syncs the mapped set; onetCodes syncs each code
 * and returns per-code errors.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  syncOccupation: vi.fn(),
  syncTopMappedOccupations: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextRequest extends Request {
    get nextUrl() {
      return new URL(this.url);
    }
  }
  return {
    NextRequest: MockNextRequest,
    NextResponse: {
      json: (body: unknown, init?: ResponseInit) =>
        new Response(JSON.stringify(body), {
          ...init,
          headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
        }),
    },
  };
});

// The route is wrapped in withApiGuc; scripts/verify-high-risk-tenant-routes.cjs requires that wrapper.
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

vi.mock('@/lib/onet/sync', () => ({
  syncOccupation: h.syncOccupation,
  syncTopMappedOccupations: h.syncTopMappedOccupations,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: h.logAuditEvent }));

const { POST } = await import('@/app/api/admin/onet/sync/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/admin/onet/sync', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/admin/onet/sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID, email: 'admin@example.test' });
    h.requireAdmin.mockResolvedValue(undefined);
    h.syncOccupation.mockResolvedValue({ ok: true });
    h.syncTopMappedOccupations.mockResolvedValue({ synced: 3, errors: [] });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before requireAdmin when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ allMapped: true }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.syncTopMappedOccupations).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when requireAdmin throws', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await POST(postRequest({ allMapped: true }) as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.requireAdmin).toHaveBeenCalledWith(ADMIN_ID);
    expect(h.syncTopMappedOccupations).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without syncing', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.syncOccupation).not.toHaveBeenCalled();
  });

  it('returns 400 when more than 50 onetCodes are sent', async () => {
    const res = await POST(postRequest({ onetCodes: Array.from({ length: 51 }, (_, i) => `15-${i}`) }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid body' });
    expect(h.syncOccupation).not.toHaveBeenCalled();
  });

  it('returns 400 when neither onetCodes nor allMapped is provided', async () => {
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Provide onetCodes or allMapped: true' });
    expect(h.syncOccupation).not.toHaveBeenCalled();
    expect(h.syncTopMappedOccupations).not.toHaveBeenCalled();
  });

  it('syncs the mapped set when allMapped is true', async () => {
    const res = await POST(postRequest({ allMapped: true }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, synced: 3, errors: [] });
    expect(h.syncTopMappedOccupations).toHaveBeenCalledTimes(1);
    expect(h.syncOccupation).not.toHaveBeenCalled();
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({ actorUserId: ADMIN_ID, action: 'admin_onet_sync', metadata: { allMapped: true } }),
    );
  });

  it('syncs each code and returns per-code errors', async () => {
    h.syncOccupation
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: 'ONET_API_KEY not configured' });
    const res = await POST(postRequest({ onetCodes: ['15-1232.00', '15-9999.00'] }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      synced: 1,
      errors: ['15-9999.00: ONET_API_KEY not configured'],
    });
    expect(h.syncOccupation).toHaveBeenCalledTimes(2);
    expect(h.syncTopMappedOccupations).not.toHaveBeenCalled();
  });

  it('returns 500 when sync throws', async () => {
    h.syncTopMappedOccupations.mockRejectedValue(new Error('onet down'));
    const res = await POST(postRequest({ allMapped: true }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
