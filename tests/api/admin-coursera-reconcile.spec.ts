// @vitest-environment node
/**
 * GET /api/admin/coursera/reconcile leftover identity. Unsigned is 401
 * before SQL. Non-admin is 403 before the roster. Learner rows currently
 * include email (pinned). Throw currently 500 `{ error: 'Unable to check
 * learner integrations' }` without echoing upstream text. Membership
 * evidence stays in integration-health.spec.ts.
 */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdminInOrg: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  getDefaultOrganizationId: vi.fn(),
  findMany: vi.fn(),
  count: vi.fn(),
  listUsers: vi.fn(),
  resolveUserIdsByCourseraEmails: vi.fn(),
  getEnrollmentReports: vi.fn(),
  captureApiError: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({ getUser: h.getUser }));
vi.mock('@/lib/auth/roles', () => ({
  isAdminInOrg: h.isAdminInOrg,
  isSuperAdmin: h.isSuperAdmin,
}));
vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
  getDefaultOrganizationId: h.getDefaultOrganizationId,
}));
vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: async (_org: string, fn: (db: unknown) => unknown) =>
    fn({ user: { findMany: h.findMany, count: h.count } }),
}));
vi.mock('@/lib/coursera/b4bClient', () => ({
  listUsers: h.listUsers,
  getEnrollmentReports: h.getEnrollmentReports,
}));
vi.mock('@/lib/coursera/resolveUserIdByEmail', () => ({
  resolveUserIdsByCourseraEmails: h.resolveUserIdsByCourseraEmails,
}));
vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

const { GET } = await import('@/app/api/admin/coursera/reconcile/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const EMAIL = 'learner@example.test';

const portal = {
  id: 'student-a',
  fullName: 'Taylor',
  email: EMAIL,
  enrolledProgram: null,
  courseraEnrollmentApproved: false,
  courseEnrollments: [],
  _count: { courseEnrollments: 0 },
  courseProgress: [],
  courseraCourseProgress: [],
};

function read(params = '') {
  return GET(new NextRequest(`https://wap.example/api/admin/coursera/reconcile${params}`));
}

describe('GET /api/admin/coursera/reconcile leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdminInOrg.mockResolvedValue(true);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.getDefaultOrganizationId.mockResolvedValue(ORG_ID);
    h.findMany.mockResolvedValue([portal]);
    h.count.mockResolvedValue(1);
    h.listUsers.mockResolvedValue({ elements: [], paging: { total: 0 } });
    h.resolveUserIdsByCourseraEmails.mockResolvedValue(new Map());
    h.getEnrollmentReports.mockResolvedValue({ elements: [] });
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await read();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 403 before the roster when the caller is not an admin', async () => {
    h.isAdminInOrg.mockResolvedValue(false);
    const res = await read();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.findMany).not.toHaveBeenCalled();
    expect(h.listUsers).not.toHaveBeenCalled();
  });

  it('currently includes the member email in learner rows', async () => {
    const res = await read();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0].email).toBe(EMAIL);
    expect(body.rows[0].fullName).toBe('Taylor');
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: ORG_ID, deletedAt: null }),
      }),
    );
  });

  it('returns 500 without upstream text when the member load throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findMany.mockRejectedValue(new Error('db.internal:5432'));
    const res = await read();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Unable to check learner integrations' });
    expect(text).not.toContain('db.internal');
    expect(h.captureApiError).toHaveBeenCalled();
    spy.mockRestore();
  });
});
