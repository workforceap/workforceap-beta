// @vitest-environment node
/**
 * GET /api/admin/email-crons/[id]/preview leftover identity. Unsigned is
 * 401 before SQL. Non-admin is 403 before org. Unknown cron is currently
 * 404 before org (pinned). Weekly recap currently still lists
 * enrolledProgram-only rows with no MEMBER_ONLY / opt-in / emailedAt
 * filter (pinned leftover vs the dry-run and Sunday cron). Recipients
 * currently include stored emails (pinned). Throw currently 500
 * `{ error: 'Unable to load the preview recipients for this email cron.' }`
 * without echoing upstream text. Org scoping stays in
 * admin-tenant-resolution.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findMany: vi.fn(),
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
    user: { findMany: h.findMany },
  },
}));

const { GET } = await import('@/app/api/admin/email-crons/[id]/preview/route');
const { MEMBER_ONLY_WHERE } = await import('@/lib/admin/memberOnlyWhere');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';

function ctx(id: string) {
  return { params: Promise.resolve({ id }) };
}

function get(id = 'weekly-recap') {
  return GET(
    new Request(`http://localhost/api/admin/email-crons/${id}/preview`) as never,
    ctx(id),
  );
}

describe('GET /api/admin/email-crons/[id]/preview leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.requireAdmin.mockResolvedValue(undefined);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findMany.mockResolvedValue([{ email: 'pat@example.test', fullName: 'Pat Rivera' }]);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await get();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 403 before org when requireAdmin throws', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await get();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('currently 404s an unknown cron before org lookup', async () => {
    const res = await get('not-a-cron');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Cron not found' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('currently lists weekly-recap recipients by enrolledProgram only, including stored emails', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      cronId: 'weekly-recap',
      count: 1,
      recipients: [{ email: 'pat@example.test', name: 'Pat Rivera' }],
    });
    expect(JSON.stringify(body)).toContain('pat@example.test');
    const where = h.findMany.mock.calls[0]?.[0]?.where as Record<string, unknown>;
    expect(where).toMatchObject({
      organizationId: ORG_ID,
      deletedAt: null,
      enrolledProgram: { not: null },
      weeklyRecaps: { none: { weekStartDate: { gte: expect.any(Date) } } },
    });
    expect(where).not.toMatchObject({ notificationsUpdates: true });
    expect(where).not.toEqual(expect.objectContaining(MEMBER_ONLY_WHERE));
    expect(JSON.stringify(where.weeklyRecaps)).not.toContain('emailedAt');
  });

  it('returns 500 without upstream text when the recipient lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findMany.mockRejectedValue(new Error('db.internal:5432'));
    const res = await get();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Unable to load the preview recipients for this email cron.' });
    expect(text).not.toContain('db.internal');
    spy.mockRestore();
  });
});
