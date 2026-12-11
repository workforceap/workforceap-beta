// @vitest-environment node
/**
 * #2937: POST/DELETE /api/admin/coursera/canonical-course-mappings answered a
 * signed-in non-admin with 401. Unsigned stays 401; non-admin is 403.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  upsert: vi.fn(),
  deleteMany: vi.fn(),
  findMany: vi.fn(),
  promote: vi.fn(),
  auditLog: vi.fn(),
}));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/auth/roles', () => ({ isAdmin: mocks.isAdmin }));
vi.mock('@/lib/tenant/organization', () => ({ getActorOrganizationId: mocks.getActorOrganizationId }));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/audit', () => ({ auditLog: mocks.auditLog }));
vi.mock('@/lib/coursera/csvImport.server', () => ({ promoteCsvProgressToCanonical: mocks.promote }));
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: async (run: (tx: unknown) => unknown) =>
      run({
        courseraCanonicalCourseMapping: { upsert: mocks.upsert, deleteMany: mocks.deleteMany },
        courseraCourseProgress: { findMany: mocks.findMany },
      }),
  },
}));

import { DELETE, POST } from '@/app/api/admin/coursera/canonical-course-mappings/route';
import { PROGRAMS } from '@/lib/content/programs';

const program = PROGRAMS.find((p) => p.courses.length > 0)!;
const course = program.courses[0];

const post = (body: unknown) =>
  (POST as unknown as (r: Request) => Promise<Response>)(
    new Request('http://localhost/api/admin/coursera/canonical-course-mappings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
const del = (id = 'coursera-course-1') =>
  (DELETE as unknown as (r: Request) => Promise<Response>)(
    new Request(`http://localhost/api/admin/coursera/canonical-course-mappings?courseraCourseId=${id}`, { method: 'DELETE' }),
  );

const validBody = {
  courseraCourseId: 'coursera-course-1',
  canonicalProgramSlug: program.slug,
  canonicalCourseSlug: course.slug,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.getUser.mockResolvedValue({ id: 'admin-1' });
  mocks.isAdmin.mockResolvedValue(true);
  mocks.getActorOrganizationId.mockResolvedValue('org-a');
  mocks.upsert.mockResolvedValue({ id: 'mapping-1' });
  mocks.deleteMany.mockResolvedValue({ count: 1 });
  mocks.findMany.mockResolvedValue([{ userId: 'learner-1' }, { userId: 'learner-2' }, { userId: null }]);
  mocks.promote.mockResolvedValue({ upserted: 2 });
  mocks.auditLog.mockResolvedValue(undefined);
});

describe('POST /api/admin/coursera/canonical-course-mappings', () => {
  it('returns 401 when signed out', async () => {
    mocks.getUser.mockResolvedValue(null);
    const res = await post(validBody);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('returns 403 (not 401) for a signed-in non-admin', async () => {
    mocks.isAdmin.mockResolvedValue(false);
    const res = await post(validBody);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.getActorOrganizationId).not.toHaveBeenCalled();
  });

  it("promotes progress only for learners in the actor's organization", async () => {
    const res = await post(validBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      mapping: { id: 'mapping-1' },
      promotedRows: 4,
      affectedUsers: 3,
    });
    expect(mocks.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { courseraCourseId: 'coursera-course-1', organizationId: 'org-a', userId: { not: null } } }),
    );
    expect(mocks.promote).toHaveBeenCalledTimes(2);
    expect(mocks.promote).toHaveBeenCalledWith({ organizationId: 'org-a', userId: 'learner-1' });
    expect(mocks.promote).toHaveBeenCalledWith({ organizationId: 'org-a', userId: 'learner-2' });
  });

  it('rejects an unknown canonical program with 400', async () => {
    const res = await post({ ...validBody, canonicalProgramSlug: 'no-such-program' });
    expect(res.status).toBe(400);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/admin/coursera/canonical-course-mappings', () => {
  it('returns 401 when signed out', async () => {
    mocks.getUser.mockResolvedValue(null);
    const res = await del();
    expect(res.status).toBe(401);
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it('returns 403 (not 401) for a signed-in non-admin', async () => {
    mocks.isAdmin.mockResolvedValue(false);
    const res = await del();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it('deletes the mapping for an admin', async () => {
    const res = await del();
    expect(res.status).toBe(200);
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { courseraCourseId: 'coursera-course-1' } });
  });
});
