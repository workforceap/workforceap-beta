// @vitest-environment node
/**
 * #2943: POST /api/admin/coursera/csv-import answered a signed-in non-admin
 * with 401. Unsigned stays 401; non-admin is 403. Ingest stays org-scoped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  detect: vi.fn(),
  parseCourse: vi.fn(),
  parsePath: vi.fn(),
  ingestCourse: vi.fn(),
  ingestPath: vi.fn(),
  auditLog: vi.fn(),
}));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/auth/roles', () => ({ isAdmin: mocks.isAdmin }));
vi.mock('@/lib/tenant/organization', () => ({ getActorOrganizationId: mocks.getActorOrganizationId }));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/audit', () => ({ auditLog: mocks.auditLog }));
vi.mock('@/lib/coursera/csvImport', () => ({
  detectCourseraCsvKind: mocks.detect,
  parseCourseActivityCsv: mocks.parseCourse,
  parseLearningPathActivityCsv: mocks.parsePath,
}));
vi.mock('@/lib/coursera/csvImport.server', () => ({
  ingestCourseActivityRows: mocks.ingestCourse,
  ingestLearningPathActivityRows: mocks.ingestPath,
}));

import { POST } from '@/app/api/admin/coursera/csv-import/route';

const CSV = 'Email,Course ID,Program Slug\nlearner@example.com,course-1,it-support\n';

const call = (body: string = CSV, headers: Record<string, string> = { 'content-type': 'text/csv' }) =>
  (POST as unknown as (r: NextRequest) => Promise<Response>)(
    new NextRequest('http://localhost/api/admin/coursera/csv-import', { method: 'POST', headers, body }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.getUser.mockResolvedValue({ id: 'admin-1' });
  mocks.isAdmin.mockResolvedValue(true);
  mocks.getActorOrganizationId.mockResolvedValue('org-a');
  mocks.detect.mockReturnValue('course-activity');
  mocks.parseCourse.mockReturnValue([{ email: 'learner@example.com' }]);
  mocks.ingestCourse.mockResolvedValue({ upserted: 1, unmatched: 0 });
  mocks.auditLog.mockResolvedValue(undefined);
});

describe('POST /api/admin/coursera/csv-import', () => {
  it('returns 401 when signed out', async () => {
    mocks.getUser.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(mocks.ingestCourse).not.toHaveBeenCalled();
  });

  it('returns 403 (not 401) for a signed-in non-admin', async () => {
    mocks.isAdmin.mockResolvedValue(false);
    const res = await call();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(mocks.getActorOrganizationId).not.toHaveBeenCalled();
    expect(mocks.ingestCourse).not.toHaveBeenCalled();
  });

  it('returns 413 when the declared body is over 5 MB', async () => {
    const res = await call(CSV, { 'content-type': 'text/csv', 'content-length': String(6 * 1024 * 1024) });
    expect(res.status).toBe(413);
    expect(mocks.ingestCourse).not.toHaveBeenCalled();
  });

  it('returns 415 for an unsupported content type', async () => {
    const res = await call('{}', { 'content-type': 'application/json' });
    expect(res.status).toBe(415);
  });

  it('returns 400 when the CSV type cannot be detected', async () => {
    mocks.detect.mockReturnValue(null);
    const res = await call();
    expect(res.status).toBe(400);
    expect(mocks.ingestCourse).not.toHaveBeenCalled();
  });

  it("ingests course activity into the actor's organization", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, kind: 'course-activity', filename: null, parsed: 1, upserted: 1, unmatched: 0 });
    expect(mocks.ingestCourse).toHaveBeenCalledWith([{ email: 'learner@example.com' }], { source: 'csv_import', organizationId: 'org-a' });
  });

  it("ingests learning-path activity into the actor's organization", async () => {
    mocks.detect.mockReturnValue('learning-path-activity');
    mocks.parsePath.mockReturnValue([{ email: 'learner@example.com', badgeSlug: 'b' }]);
    mocks.ingestPath.mockResolvedValue({ upserted: 1 });
    const res = await call();
    expect(res.status).toBe(200);
    expect(mocks.ingestPath).toHaveBeenCalledWith([{ email: 'learner@example.com', badgeSlug: 'b' }], {
      source: 'csv_import',
      organizationId: 'org-a',
    });
  });
});
