// @vitest-environment node
/**
 * GET/PATCH /api/admin/members/at-risk lists saved cases and writes HITL
 * outreach. Unsigned is 401 before SQL. Non-staff is 403 before org.
 * HITL parses after auth. Foreign/unassigned alerts
 * 404 without executeHitlOutreachAction. The queue owns status changes;
 * the route records intent and outcome using the same decision ID.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireAdminOrCounselor: vi.fn(),
  isSuperAdmin: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  loadPersistedAtRiskMembers: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  assertStaffCanAccessMemberRecord: vi.fn(),
  executeHitlOutreachAction: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/roles', () => ({
  requireAdminOrCounselor: h.requireAdminOrCounselor,
  isSuperAdmin: h.isSuperAdmin,
  isAdmin: h.isAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/member/persistedAtRisk', () => ({
  loadPersistedAtRiskMembers: h.loadPersistedAtRiskMembers,
}));

vi.mock('@/lib/counselor/staffMemberAccess', () => ({
  assertStaffCanAccessMemberRecord: h.assertStaffCanAccessMemberRecord,
}));

vi.mock('@/lib/counselor/hitlOutreachQueue', () => ({
  executeHitlOutreachAction: h.executeHitlOutreachAction,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    atRiskAlert: { findFirst: h.findFirst, update: h.update },
    $transaction: vi.fn(async (arg: unknown) => {
      return typeof arg === 'function'
        ? (arg as (tx: typeof prisma) => unknown)(prisma)
        : Promise.all(arg as unknown[]);
    }),
  };
  return { prisma };
});

const { GET, PATCH } = await import('@/app/api/admin/members/at-risk/route');

const ACTOR_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const QUEUE_ID = 'decision-123';
const ALERT_ID = '550e8400-e29b-41d4-a716-4466554400a1';

function getRequest() {
  return new Request('http://localhost/api/admin/members/at-risk');
}

function patch(body: unknown) {
  return PATCH(
    new Request('http://localhost/api/admin/members/at-risk', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
  );
}

describe('GET /api/admin/members/at-risk leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.requireAdminOrCounselor.mockResolvedValue({ ok: true, userId: ACTOR_ID });
    h.isSuperAdmin.mockResolvedValue(false);
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.loadPersistedAtRiskMembers.mockResolvedValue({ total: 0, rows: [] });
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.requireAdminOrCounselor.mockResolvedValue({ ok: false, error: 'Unauthorized', status: 401 });
    const res = await GET(getRequest());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.loadPersistedAtRiskMembers).not.toHaveBeenCalled();
  });

  it('returns 403 before org when the caller is not staff', async () => {
    h.requireAdminOrCounselor.mockResolvedValue({
      ok: false,
      error: 'Forbidden: admin or counselor access required',
      status: 403,
    });
    const res = await GET(getRequest());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden: admin or counselor access required' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.loadPersistedAtRiskMembers).not.toHaveBeenCalled();
  });

  it('returns 500 without upstream text when the reader throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.loadPersistedAtRiskMembers.mockRejectedValue(new Error('db.internal:5432'));
    const res = await GET(getRequest());
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Failed to fetch at-risk members' });
    expect(text).not.toContain('db.internal');
    spy.mockRestore();
  });
});

describe('PATCH /api/admin/members/at-risk leftover HITL writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.requireAdminOrCounselor.mockResolvedValue({ ok: true, userId: ACTOR_ID });
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ id: ALERT_ID, userId: MEMBER_ID });
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(true);
    h.executeHitlOutreachAction.mockResolvedValue({
      ok: true,
      action: 'send_momentum_email',
      outcome: 'sent_momentum',
      emailSent: true,
    });
    h.update.mockResolvedValue({ id: ALERT_ID, status: 'acknowledged' });
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.requireAdminOrCounselor.mockResolvedValue({ ok: false, error: 'Unauthorized', status: 401 });
    const res = await patch({ alertId: ALERT_ID, queueId: QUEUE_ID, hitlAction: 'send_momentum_email' });
    expect(res.status).toBe(401);
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.executeHitlOutreachAction).not.toHaveBeenCalled();
  });

  it('returns 403 before org when the caller is not staff', async () => {
    h.requireAdminOrCounselor.mockResolvedValue({
      ok: false,
      error: 'Forbidden: admin or counselor access required',
      status: 403,
    });
    const res = await patch({ alertId: ALERT_ID, queueId: QUEUE_ID, hitlAction: 'send_momentum_email' });
    expect(res.status).toBe(403);
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.executeHitlOutreachAction).not.toHaveBeenCalled();
  });

  it('currently parses after auth and rejects invalid JSON without a lookup', async () => {
    const res = await patch('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.executeHitlOutreachAction).not.toHaveBeenCalled();
  });

  it('returns 400 without HITL for an unknown hitlAction', async () => {
    const res = await patch({ alertId: ALERT_ID, queueId: QUEUE_ID, hitlAction: 'email_everyone' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid alertId or status' });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.executeHitlOutreachAction).not.toHaveBeenCalled();
  });

  it('rejects a stale client that has no decision ID before looking up the alert', async () => {
    const res = await patch({ alertId: ALERT_ID, hitlAction: 'approve_stall_email' });
    expect(res.status).toBe(400);
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.executeHitlOutreachAction).not.toHaveBeenCalled();
  });

  it('returns 404 without HITL for a foreign-org alert', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await patch({ alertId: ALERT_ID, queueId: QUEUE_ID, hitlAction: 'send_momentum_email' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Alert not found' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: ALERT_ID, user: { organizationId: ORG_ID } },
      select: { id: true, userId: true },
    });
    expect(h.executeHitlOutreachAction).not.toHaveBeenCalled();
  });

  it('returns 404 without HITL when caseload access fails', async () => {
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(false);
    const res = await patch({ alertId: ALERT_ID, queueId: QUEUE_ID, hitlAction: 'approve_stall_email' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Alert not found' });
    expect(h.assertStaffCanAccessMemberRecord).toHaveBeenCalledWith(ACTOR_ID, MEMBER_ID);
    expect(h.executeHitlOutreachAction).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('audits the exact approval before dispatch and never re-stamps the claimed case', async () => {
    const res = await patch({ alertId: ALERT_ID, queueId: QUEUE_ID, hitlAction: 'send_momentum_email' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.hitl.emailSent).toBe(true);
    expect(h.executeHitlOutreachAction).toHaveBeenCalledWith({
      actorUserId: ACTOR_ID,
      organizationId: ORG_ID,
      queueId: QUEUE_ID,
      memberId: MEMBER_ID,
      action: 'send_momentum_email',
      alertId: ALERT_ID,
    });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.auditLog).toHaveBeenCalledTimes(2);
    expect(h.auditLog).toHaveBeenNthCalledWith(1, expect.objectContaining({
      metadata: expect.objectContaining({ alertId: ALERT_ID, queueId: QUEUE_ID, outcome: 'requested' }),
    }));
    expect(h.auditLog.mock.invocationCallOrder[0]).toBeLessThan(h.executeHitlOutreachAction.mock.invocationCallOrder[0]);
    expect(h.auditLog.mock.invocationCallOrder[1]).toBeGreaterThan(h.executeHitlOutreachAction.mock.invocationCallOrder[0]);
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ACTOR_ID,
        action: 'counselor_hitl_outreach_send_momentum_email',
        targetType: 'user',
        targetId: MEMBER_ID,
        metadata: expect.objectContaining({
          alertId: ALERT_ID,
          hitlAction: 'send_momentum_email',
          queueId: QUEUE_ID,
          outcome: 'sent_momentum',
          emailSent: true,
        }),
      }),
    );
  });

  it('leaves resolution to the transactional claim and audits a no-send dismissal', async () => {
    h.executeHitlOutreachAction.mockResolvedValue({
      ok: true,
      action: 'dismiss_outreach',
      outcome: 'dismissed',
      emailSent: false,
    });
    const res = await patch({ alertId: ALERT_ID, queueId: QUEUE_ID, hitlAction: 'dismiss_outreach' });
    expect(res.status).toBe(200);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.auditLog).toHaveBeenLastCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ queueId: QUEUE_ID, outcome: 'dismissed', emailSent: false }),
    }));
  });

  it('returns the HITL error status without an alert stamp when the action fails', async () => {
    h.executeHitlOutreachAction.mockResolvedValue({
      ok: false,
      error: 'Member has no email address on file',
      status: 400,
    });
    const res = await patch({ alertId: ALERT_ID, queueId: QUEUE_ID, hitlAction: 'approve_stall_email' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Member has no email address on file' });
    expect(h.auditLog).toHaveBeenLastCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ queueId: QUEUE_ID, outcome: 'rejected_or_failed', emailSent: false }),
    }));
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 500 without upstream text when the alert lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findFirst.mockRejectedValue(new Error('deadlock on db.internal:5432'));
    const res = await patch({ alertId: ALERT_ID, queueId: QUEUE_ID, hitlAction: 'send_momentum_email' });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Failed to update alert' });
    expect(text).not.toContain('db.internal');
    expect(h.executeHitlOutreachAction).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
