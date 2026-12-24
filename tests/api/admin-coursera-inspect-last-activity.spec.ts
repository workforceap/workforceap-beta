// @vitest-environment node
/**
 * GET /api/admin/coursera/inspect-by-email leftover lastActivityAt. Auth
 * and roster diagnosis stay in admin-coursera-inspect-by-email.spec.ts.
 * CourseProgress currently still orders by lastUpdatedAt while selecting
 * lastActivityAt (pinned). The dossier currently reports lastActivityAt
 * from that learner-activity column, never lastUpdatedAt.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdminInOrg: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  getDefaultOrganizationId: vi.fn(),
  findManyUsers: vi.fn(),
  progressFindMany: vi.fn(),
  memberProgressCount: vi.fn(),
  mappingRaw: vi.fn(),
  statementRaw: vi.fn(),
  unprocessedRaw: vi.fn(),
  listAllUsers: vi.fn(),
  getEnrollmentReports: vi.fn(),
  getCourseGradebookReports: vi.fn(),
  ensureCourseraMappingTables: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  isAdminInOrg: h.isAdminInOrg,
  isSuperAdmin: h.isSuperAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
  getDefaultOrganizationId: h.getDefaultOrganizationId,
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn(async (_orgId: string, fn: (db: unknown) => unknown) =>
    fn({ user: { findMany: h.findManyUsers } }),
  ),
}));

vi.mock('@/lib/coursera/b4bClient', () => ({
  listAllUsers: h.listAllUsers,
  getEnrollmentReports: h.getEnrollmentReports,
  getCourseGradebookReports: h.getCourseGradebookReports,
}));

vi.mock('@/lib/xapi/mappings', () => ({
  ensureCourseraMappingTables: h.ensureCourseraMappingTables,
}));

vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: vi.fn() }));

vi.mock('@/lib/db/prisma', () => {
  const tx = {
    courseProgress: { findMany: h.progressFindMany },
    memberProgramProgress: { count: h.memberProgressCount },
    $queryRaw: (strings: TemplateStringsArray, ...args: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('FROM coursera_identity_mappings')) return h.mappingRaw(strings, ...args);
      if (sql.includes('FROM xapi_statements')) return h.statementRaw(strings, ...args);
      if (sql.includes('FROM coursera_xapi_events')) return h.unprocessedRaw(strings, ...args);
      throw new Error('Unexpected raw query');
    },
  };
  return {
    prisma: {
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    },
  };
});

const { GET } = await import('@/app/api/admin/coursera/inspect-by-email/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const EMAIL = 'learner@example.test';
const member = {
  id: 'member',
  email: EMAIL,
  organizationId: ORG_ID,
  profile: { role: 'member' },
  userRoles: [],
  courseEnrollments: [],
  enrolledProgram: null,
};

function request() {
  const url = new URL('http://localhost/api/admin/coursera/inspect-by-email');
  url.searchParams.set('email', EMAIL);
  return new Request(url);
}

describe('GET /api/admin/coursera/inspect-by-email leftover lastActivityAt', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.getDefaultOrganizationId.mockResolvedValue(ORG_ID);
    h.isAdminInOrg.mockResolvedValue(true);
    h.isSuperAdmin.mockResolvedValue(false);
    h.findManyUsers.mockResolvedValue([member]);
    h.progressFindMany.mockResolvedValue([]);
    h.memberProgressCount.mockResolvedValue(0);
    h.mappingRaw.mockResolvedValue([]);
    h.statementRaw.mockResolvedValue([{ count: BigInt(0), latest: null }]);
    h.unprocessedRaw.mockResolvedValue([]);
    h.listAllUsers.mockResolvedValue({ elements: [], pagesFetched: 1, complete: true });
    h.getEnrollmentReports.mockResolvedValue({ elements: [] });
    h.getCourseGradebookReports.mockResolvedValue({ elements: [] });
    h.ensureCourseraMappingTables.mockResolvedValue(undefined);
  });

  it('currently still orders CourseProgress by lastUpdatedAt while selecting lastActivityAt', async () => {
    await GET(request() as never);
    expect(h.progressFindMany).toHaveBeenCalledWith({
      where: { userId: 'member' },
      select: {
        courseId: true,
        courseSlug: true,
        programSlug: true,
        status: true,
        lastActivityAt: true,
      },
      orderBy: { lastUpdatedAt: 'desc' },
      take: 100,
    });
  });

  it('reports lastActivityAt from the learner-activity column, never lastUpdatedAt', async () => {
    const studied = new Date('2026-11-05T12:00:00.000Z');
    const synced = new Date('2026-12-20T12:00:00.000Z');
    h.progressFindMany.mockResolvedValue([
      {
        courseId: 'course-1',
        courseSlug: 'course-1',
        programSlug: 'cyber',
        status: 'IN_PROGRESS',
        lastActivityAt: studied,
        lastUpdatedAt: synced,
      },
    ]);

    const body = await (await GET(request() as never)).json();
    expect(body.wap.enrollments).toEqual([
      {
        courseId: 'course-1',
        programSlug: 'cyber',
        status: 'IN_PROGRESS',
        lastActivityAt: studied.toISOString(),
      },
    ]);
    expect(JSON.stringify(body.wap.enrollments)).not.toContain(synced.toISOString());
  });
});
