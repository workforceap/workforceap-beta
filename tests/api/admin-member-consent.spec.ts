// @vitest-environment node
/**
 * PATCH /api/admin/members/[id]/consent writes parent/guardian PII onto
 * a tenant member's profile. Unsigned is 401 before SQL. Non-admin is
 * 403 before org resolution. Invalid JSON currently resolves the actor
 * org first (pinned). javascript: phone is currently stored (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  upsert: vi.fn(),
  scopedOrg: vi.fn(),
  auditLog: vi.fn(),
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

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn(async (orgId: string, fn: (db: unknown) => unknown) => {
    h.scopedOrg(orgId);
    return fn({
      user: { findFirst: h.findFirst },
      profile: { upsert: h.upsert },
    });
  }),
}));

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

const { PATCH } = await import('@/app/api/admin/members/[id]/consent/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

function patch(body: unknown, id = MEMBER_ID) {
  return PATCH(
    new Request(`http://localhost/api/admin/members/${id}/consent`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ id }) },
  );
}

describe('PATCH /api/admin/members/[id]/consent leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ id: MEMBER_ID });
    h.upsert.mockResolvedValue({ userId: MEMBER_ID });
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await patch({ parentalConsentGiven: true });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 403 before org resolution when requireAdmin throws', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await patch({ parentalConsentGiven: true });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('currently resolves the actor org before parse when the body is invalid JSON', async () => {
    const res = await patch('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Expected object, received null' });
    expect(h.getActorOrganizationId).toHaveBeenCalledWith(ADMIN_ID);
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 400 without an upsert for a non-email guardian address', async () => {
    const res = await patch({ parentGuardianEmail: 'not-an-email' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid email' });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('returns 404 without an upsert for a foreign member', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await patch({ parentalConsentGiven: true }, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.scopedOrg).toHaveBeenCalledWith(ORG_ID);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID },
      select: { id: true },
    });
    expect(h.upsert).not.toHaveBeenCalled();
  });

  it('upserts guardian PII under the actor org and memberId', async () => {
    const res = await patch({
      isMinor: true,
      parentGuardianName: '  Pat Guardian  ',
      parentGuardianEmail: 'pat.guardian@example.test',
      parentGuardianPhone: '5125550100',
      parentalConsentGiven: true,
      schoolName: 'Example HS',
      gradeLevel: '11',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.upsert).toHaveBeenCalledTimes(1);
    const arg = h.upsert.mock.calls[0][0] as {
      where: { userId: string };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    expect(arg.where).toEqual({ userId: MEMBER_ID });
    expect(arg.create).toEqual(
      expect.objectContaining({
        userId: MEMBER_ID,
        isMinor: true,
        parentGuardianName: 'Pat Guardian',
        parentGuardianEmail: 'pat.guardian@example.test',
        parentGuardianPhone: '5125550100',
        parentalConsentGiven: true,
        schoolName: 'Example HS',
        gradeLevel: '11',
      }),
    );
    expect(arg.update).toEqual(
      expect.objectContaining({
        isMinor: true,
        parentGuardianName: 'Pat Guardian',
        parentGuardianEmail: 'pat.guardian@example.test',
        parentGuardianPhone: '5125550100',
        parentalConsentGiven: true,
      }),
    );
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ADMIN_ID,
        action: 'admin_member_consent_updated',
        targetId: MEMBER_ID,
      }),
    );
  });

  it('currently stores a javascript: guardian phone', async () => {
    const res = await patch({ parentGuardianPhone: 'javascript:alert(1)' });
    expect(res.status).toBe(200);
    expect(h.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ parentGuardianPhone: 'javascript:alert(1)' }),
        update: expect.objectContaining({ parentGuardianPhone: 'javascript:alert(1)' }),
      }),
    );
  });

  it('stores a blank guardian email as null', async () => {
    const res = await patch({ parentGuardianEmail: '' });
    expect(res.status).toBe(200);
    expect(h.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ parentGuardianEmail: null }),
        update: expect.objectContaining({ parentGuardianEmail: null }),
      }),
    );
  });

  it('returns 500 when the profile write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.upsert.mockRejectedValue(new Error('db down'));
    const res = await patch({ parentalConsentGiven: true });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
