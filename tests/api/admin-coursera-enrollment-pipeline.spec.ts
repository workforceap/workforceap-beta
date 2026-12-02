// @vitest-environment node
/**
 * #2937: GET /api/admin/coursera/enrollment-pipeline let `requireAdmin`
 * throw into the generic catch, so signed-in non-admins got a 500.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  loadCourseraEnrollmentPipeline: vi.fn(),
}));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
// Real requireAdmin semantics (throws when isAdmin is false).
vi.mock('@/lib/auth/roles', () => ({
  requireAdmin: async (userId: string) => {
    if (!(await mocks.isAdmin(userId))) throw new Error('Forbidden: admin access required');
  },
}));
vi.mock('@/lib/tenant/organization', () => ({ getActorOrganizationId: mocks.getActorOrganizationId }));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/admin/courseraEnrollmentPipeline', () => ({
  loadCourseraEnrollmentPipeline: mocks.loadCourseraEnrollmentPipeline,
}));

import { GET } from '@/app/api/admin/coursera/enrollment-pipeline/route';

const call = () => (GET as unknown as () => Promise<Response>)();

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.getUser.mockResolvedValue({ id: 'admin-1' });
  mocks.isAdmin.mockResolvedValue(true);
  mocks.getActorOrganizationId.mockResolvedValue('org-a');
  mocks.loadCourseraEnrollmentPipeline.mockResolvedValue({ rows: [], summary: { total: 0 } });
});

describe('GET /api/admin/coursera/enrollment-pipeline', () => {
  it('returns 401 when signed out', async () => {
    mocks.getUser.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(401);
    expect(mocks.loadCourseraEnrollmentPipeline).not.toHaveBeenCalled();
  });

  it('returns 403 (not 500) for a signed-in non-admin', async () => {
    mocks.isAdmin.mockResolvedValue(false);
    const res = await call();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(mocks.getActorOrganizationId).not.toHaveBeenCalled();
    expect(mocks.loadCourseraEnrollmentPipeline).not.toHaveBeenCalled();
  });

  it("loads the pipeline for the actor's organization", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ rows: [], summary: { total: 0 } });
    expect(mocks.getActorOrganizationId).toHaveBeenCalledWith('admin-1');
    expect(mocks.loadCourseraEnrollmentPipeline).toHaveBeenCalledWith('org-a');
  });

  it('returns a generic 500 when the loader throws', async () => {
    mocks.loadCourseraEnrollmentPipeline.mockRejectedValue(new Error('UPSTREAM_SECRET_DB_TOKEN_5432'));
    const res = await call();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('UPSTREAM_SECRET_DB_TOKEN_5432');
    expect(JSON.parse(text)).toEqual({ error: 'Internal server error' });
  });
});
