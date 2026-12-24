// @vitest-environment node
/**
 * POST /api/admin/email-crons/[id]/dry-run leftover identity. Unsigned is
 * 401 before SQL. Non-admin is 403 before org. Unknown cron is currently
 * 404 before org (pinned). Weekly recap currently returns the stored
 * sample email (pinned) and uses the same MEMBER_ONLY / opt-in / emailedAt
 * audience as /api/cron/weekly-recap. Throw currently 500
 * `{ error: 'Unable to run the dry run for this email cron.' }` without
 * echoing upstream text. Org scoping stays in admin-tenant-resolution;
 * the 500 string stays in api-error-echo-sweep.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findMany: vi.fn(),
  count: vi.fn(),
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
  isSuperAdmin: h.isSuperAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function'
        ? (arg as (tx: unknown) => unknown)(prisma)
        : Promise.all(arg as unknown[]);
    }),
    user: { findMany: h.findMany, count: h.count },
  },
}));

const { POST } = await import('@/app/api/admin/email-crons/[id]/dry-run/route');
const { MEMBER_ONLY_WHERE } = await import('@/lib/admin/memberOnlyWhere');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

function post(id = 'weekly-recap') {
  return POST(
    new Request(`http://localhost/api/admin/email-crons/${id}/dry-run`, { method: 'POST' }) as never,
    ctx(id),
  );
}

describe('POST /api/admin/email-crons/[id]/dry-run leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findMany.mockResolvedValue([{ email: 'pat@example.test', fullName: 'Pat Rivera' }]);
    h.count.mockResolvedValue(1);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 403 before org when requireAdmin throws', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await post();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('currently 404s an unknown cron before org lookup', async () => {
    const res = await post('not-a-cron');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Cron not found' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('counts only opted-in members and currently returns the stored sample email', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      cronId: 'weekly-recap',
      recipientCount: 1,
      sampleRecipient: { email: 'pat@example.test', name: 'Pat Rivera' },
    });
    expect(JSON.stringify(body)).toContain('pat@example.test');
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: ORG_ID,
          deletedAt: null,
          notificationsUpdates: true,
          ...MEMBER_ONLY_WHERE,
          weeklyRecaps: { none: { weekStartDate: { gte: expect.any(Date) }, emailedAt: { not: null } } },
        }),
        take: 1,
      }),
    );
  });

  it('returns 500 without upstream text when the sample lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findMany.mockRejectedValue(new Error('db.internal:5432'));
    const res = await post();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Unable to run the dry run for this email cron.' });
    expect(text).not.toContain('db.internal');
    spy.mockRestore();
  });
});
