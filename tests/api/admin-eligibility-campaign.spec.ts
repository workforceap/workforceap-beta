// @vitest-environment node
/**
 * POST /api/admin/members/send-eligibility-campaign emails eligibility
 * links to tenant members. Unsigned is 401. Non-admin is 403 before
 * rate-limit. Over-quota is 429 before parse. Invalid JSON currently
 * proceeds as {} and sends (pinned). Dry-run lists emails without send.
 * Live send uses caller org + each member email, not a body address.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  checkBulkEmailRateLimit: vi.fn(),
  getActorOrganizationId: vi.fn(),
  withTenantScope: vi.fn(),
  findMany: vi.fn(),
  sendEligibilityLink: vi.fn(),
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

vi.mock('@/lib/rate-limit', () => ({
  checkBulkEmailRateLimit: h.checkBulkEmailRateLimit,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: h.withTenantScope,
}));

vi.mock('@/lib/email', () => ({
  sendEligibilityLink: h.sendEligibilityLink,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
  auditRequestMeta: vi.fn(() => ({})),
}));

const { POST } = await import('@/app/api/admin/members/send-eligibility-campaign/route');
const { ELIGIBILITY_SOFT_DEADLINE_LABEL } = await import('@/lib/admin/eligibilityDatasheet');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const SITE = process.env.NEXT_PUBLIC_SITE_URL || 'https://www.workforceap.org';
const recipients = [
  { id: MEMBER_ID, email: 'ada@org.test', fullName: 'Ada Member', organizationId: ORG_ID },
  { id: '550e8400-e29b-41d4-a716-446655440004', email: '', fullName: 'No Email', organizationId: ORG_ID },
];

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/admin/members/send-eligibility-campaign', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/admin/members/send-eligibility-campaign', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID, email: 'admin@example.test' });
    h.isAdmin.mockResolvedValue(true);
    h.checkBulkEmailRateLimit.mockResolvedValue({ success: true });
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.withTenantScope.mockImplementation(async (_orgId: string, fn: (db: { user: { findMany: typeof h.findMany } }) => unknown) =>
      fn({ user: { findMany: h.findMany } }),
    );
    h.findMany.mockResolvedValue(recipients);
    h.sendEligibilityLink.mockResolvedValue({ ok: true });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before isAdmin when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ dryRun: true }) as never);
    expect(res.status).toBe(401);
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.checkBulkEmailRateLimit).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 403 before rate-limit when the caller is not admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await POST(postRequest({ dryRun: true }) as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.checkBulkEmailRateLimit).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 429 before parse when bulk-email quota is exceeded', async () => {
    h.checkBulkEmailRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest({ dryRun: true }) as never);
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('3600');
    expect(h.findMany).not.toHaveBeenCalled();
    expect(h.sendEligibilityLink).not.toHaveBeenCalled();
  });

  it('returns 400 when limit is over 100', async () => {
    const res = await POST(postRequest({ dryRun: true, limit: 101 }) as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Invalid input');
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('dry-run lists tenant emails without sending', async () => {
    const res = await POST(postRequest({ dryRun: true }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      dryRun: true,
      softDeadline: ELIGIBILITY_SOFT_DEADLINE_LABEL,
      lockout: false,
      recipientCount: 2,
      recipients: [
        { id: MEMBER_ID, email: 'ada@org.test', fullName: 'Ada Member' },
        { id: '550e8400-e29b-41d4-a716-446655440004', email: '', fullName: 'No Email' },
      ],
    });
    expect(h.withTenantScope).toHaveBeenCalledWith(ORG_ID, expect.any(Function));
    expect(h.findMany.mock.calls[0][0].take).toBe(100);
    expect(h.findMany.mock.calls[0][0].where.AND).toEqual(
      expect.arrayContaining([{ applyEligibilityScreenings: { none: {} } }]),
    );
    expect(h.sendEligibilityLink).not.toHaveBeenCalled();
  });

  it('sends to each member email in the actor org and skips blank addresses', async () => {
    const res = await POST(postRequest({ dryRun: false, limit: 25 }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      dryRun: false,
      softDeadline: ELIGIBILITY_SOFT_DEADLINE_LABEL,
      lockout: false,
      sent: 1,
      attempted: 2,
      errors: [],
    });
    expect(h.findMany.mock.calls[0][0].take).toBe(25);
    expect(h.sendEligibilityLink).toHaveBeenCalledTimes(1);
    expect(h.sendEligibilityLink).toHaveBeenCalledWith({
      to: 'ada@org.test',
      name: 'Ada Member',
      url: `${SITE}/dashboard/eligibility`,
      orgId: ORG_ID,
      softDeadlineReminder: true,
    });
  });

  it('currently treats invalid JSON as {} and sends (pinned)', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(200);
    expect((await res.json()).dryRun).toBe(false);
    expect(h.sendEligibilityLink).toHaveBeenCalledTimes(1);
  });

  it('omits the missing-screening clause when missingScreeningOnly is false', async () => {
    const res = await POST(postRequest({ dryRun: true, missingScreeningOnly: false }) as never);
    expect(res.status).toBe(200);
    expect(h.findMany.mock.calls[0][0].where.AND).not.toContainEqual({
      applyEligibilityScreenings: { none: {} },
    });
  });

  it('returns 500 when the tenant read throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({ dryRun: true }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
