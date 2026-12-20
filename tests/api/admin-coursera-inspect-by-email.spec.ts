// @vitest-environment node
/**
 * GET /api/admin/coursera/inspect-by-email builds a PII dossier. Org admins
 * must resolve an actor org and pass isAdminInOrg before the tenant lookup.
 * A missing WAP user skips local mapping/xAPI for org admins; super-admins
 * still read xAPI by email with no org filter — pin that rather than
 * "fixing" it. Roster fetch failures stay 200 with diagnosis.
 */
import { Prisma } from '@prisma/client';
import { READ_ONLY_PORTAL_AUDIT_HEADER } from '@/lib/audit/readOnlyPortalAudit';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdminInOrg: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  getDefaultOrganizationId: vi.fn(),
  scopedOrg: vi.fn(),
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
  captureApiError: vi.fn(),
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      }),
  },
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
  withTenantScope: vi.fn(async (orgId: string, fn: (db: unknown) => unknown) => {
    h.scopedOrg(orgId);
    return fn({ user: { findMany: h.findManyUsers } });
  }),
}));

vi.mock('@/lib/coursera/b4bClient', () => ({
  listAllUsers: h.listAllUsers,
  getEnrollmentReports: h.getEnrollmentReports,
  getCourseGradebookReports: h.getCourseGradebookReports,
}));

vi.mock('@/lib/xapi/mappings', () => ({
  ensureCourseraMappingTables: h.ensureCourseraMappingTables,
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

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
  id: 'member', email: EMAIL, organizationId: ORG_ID, profile: { role: 'member' },
  userRoles: [], courseEnrollments: [], enrolledProgram: null,
};
const emptyReview = {
  total: 0, pending: 0, processed: 0, unknown: 0, unresolvedCourse: 0, unmatched: 0, received: 0, errors: 0,
};

function request(email = EMAIL) {
  const url = new URL('http://localhost/api/admin/coursera/inspect-by-email');
  if (email !== undefined) url.searchParams.set('email', email);
  return new Request(url);
}

describe('GET /api/admin/coursera/inspect-by-email', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.getDefaultOrganizationId.mockResolvedValue(ORG_ID);
    h.isAdminInOrg.mockResolvedValue(true);
    h.isSuperAdmin.mockResolvedValue(false);
    h.findManyUsers.mockResolvedValue([]);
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

  it('returns 401 before org resolution when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(request() as never);
    expect(res.status).toBe(401);
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findManyUsers).not.toHaveBeenCalled();
  });

  it('returns 403 when actor-org resolution throws', async () => {
    h.getActorOrganizationId.mockRejectedValue(new Error('org down'));
    const res = await GET(request() as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.isAdminInOrg).not.toHaveBeenCalled();
    expect(h.findManyUsers).not.toHaveBeenCalled();
  });

  it('returns 403 before lookup when the caller is not an admin in the actor org', async () => {
    h.isAdminInOrg.mockResolvedValue(false);
    const res = await GET(request() as never);
    expect(res.status).toBe(403);
    expect(h.isAdminInOrg).toHaveBeenCalledWith(ADMIN_ID, ORG_ID);
    expect(h.findManyUsers).not.toHaveBeenCalled();
    expect(h.listAllUsers).not.toHaveBeenCalled();
  });

  it('returns 400 for a missing or invalid email before the tenant lookup', async () => {
    const missing = await GET(request('') as never);
    expect(missing.status).toBe(400);
    const invalid = await GET(request('not-an-email') as never);
    expect(invalid.status).toBe(400);
    expect(h.findManyUsers).not.toHaveBeenCalled();
  });

  it('looks up the WAP user in the actor org and skips xAPI when no member exists', async () => {
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(h.scopedOrg).toHaveBeenCalledWith(ORG_ID);
    expect(h.listAllUsers).not.toHaveBeenCalled();
    expect(h.getEnrollmentReports).not.toHaveBeenCalled();
    expect(h.getCourseGradebookReports).not.toHaveBeenCalled();
    expect(body.coursera.foundInRoster).toBeNull();
    expect(h.findManyUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          deletedAt: null,
          email: { equals: EMAIL, mode: 'insensitive' },
        },
      }),
    );
    expect(h.statementRaw).not.toHaveBeenCalled();
    expect(h.unprocessedRaw).not.toHaveBeenCalled();
    expect(h.ensureCourseraMappingTables).not.toHaveBeenCalled();
    expect(body.wap.userId).toBeNull();
    expect(body.xapiActivity).toEqual({
      statementCount: 0,
      latestStatementAt: null,
      unprocessedCount: 0,
      review: emptyReview,
    });
    expect(body.diagnosis.some((line: string) => line.includes('No WAP user'))).toBe(true);
  });

  it.each(['non-provider org', 'config unavailable', 'read-only audit', 'super-admin audit', 'super-admin outside provider org'])(
    'keeps local evidence but suppresses all provider calls and recommendations for %s',
    async (mode) => {
      h.findManyUsers.mockResolvedValue([member]);
      h.isSuperAdmin.mockResolvedValue(mode.startsWith('super-admin'));
      const req = request();
      if (mode.includes('audit')) req.headers.set(READ_ONLY_PORTAL_AUDIT_HEADER, '1');
      else if (mode === 'config unavailable') h.getDefaultOrganizationId.mockRejectedValue(new Error('private config'));
      else h.getDefaultOrganizationId.mockResolvedValue('another-org');
      h.listAllUsers.mockResolvedValue({ elements: [{ email: EMAIL }], pagesFetched: 1 });
      const res = await GET(req as never);
      const body = await res.json();
      expect(h.listAllUsers).not.toHaveBeenCalled();
      expect(h.getEnrollmentReports).not.toHaveBeenCalled();
      expect(h.getCourseGradebookReports).not.toHaveBeenCalled();
      expect(body.wap.userId).toBe(member.id);
      expect(body.coursera).toMatchObject({ foundInRoster: null, rosterEntry: null, enrollmentReports: [], gradebookReports: [] });
      expect(body.diagnosis.join(' ')).toMatch(/Coursera.*unavailable/);
      expect(body.diagnosis.join(' ')).not.toMatch(/private config|does NOT include|Add to WorkforceAP|has not started/i);
    },
  );

  it('rejects wildcard-only email matches before loading local or provider data', async () => {
    h.findManyUsers.mockResolvedValue([member]);
    const body = await (await GET(request('%@example.test') as never)).json();
    expect(body.wap.userId).toBeNull();
    expect(h.progressFindMany).not.toHaveBeenCalled();
    expect(h.mappingRaw).not.toHaveBeenCalled();
    expect(h.statementRaw).not.toHaveBeenCalled();
    expect(h.unprocessedRaw).not.toHaveBeenCalled();
    expect(h.listAllUsers).not.toHaveBeenCalled();
    expect(h.getEnrollmentReports).not.toHaveBeenCalled();
  });

  it('selects the literal underscore candidate and uses exact, scoped SQL for statement activity', async () => {
    const email = 'l_arner@example.test';
    h.findManyUsers.mockResolvedValue([member, { ...member, email: email.toUpperCase(), id: 'exact' }]);
    const latest = new Date('2026-08-25T12:34:00Z');
    h.statementRaw.mockResolvedValue([{ count: BigInt(9), latest }]);
    const res = await GET(request(email) as never);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const body = await res.json();
    expect(body.wap.userId).toBe('exact');
    expect(body.xapiActivity).toMatchObject({ statementCount: 9, latestStatementAt: latest.toISOString() });
    expect(h.getDefaultOrganizationId).toHaveBeenCalledWith({ readOnlyAudit: true });
    expect(h.getCourseGradebookReports).toHaveBeenCalledWith(expect.objectContaining({ emailOrExternalId: email }));
    const [strings, ...params] = h.statementRaw.mock.calls[0]!;
    const query = Prisma.sql(strings, ...params);
    expect(query.text).toMatch(/LOWER\(actor_email\) = \$1/);
    expect(query.text).toMatch(/AND organization_id = \$2/);
    expect(query.values).toEqual([email, ORG_ID]);
  });

  it('scopes activity to its recorded org and reports progress without a program assignment', async () => {
    h.findManyUsers.mockResolvedValue([member]);
    h.progressFindMany.mockResolvedValue([{ courseId: 'course-1', status: 'COMPLETED' }]);
    h.listAllUsers.mockResolvedValue({ elements: [{ email: EMAIL }], pagesFetched: 1 });
    h.getEnrollmentReports.mockResolvedValue({ elements: [{ contentId: 'course-1' }] });
    h.unprocessedRaw.mockResolvedValue([{
      total: BigInt(7), pending: BigInt(2), processed: BigInt(4), unknown: BigInt(1),
      unresolvedCourse: BigInt(3), unmatched: BigInt(2), received: BigInt(1), errors: BigInt(1),
    }]);
    const response = await GET(request() as never);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.xapiActivity.unprocessedCount).toBe(2);
    expect(body.xapiActivity.review).toEqual({
      total: 7, pending: 2, processed: 4, unknown: 1,
      unresolvedCourse: 3, unmatched: 2, received: 1, errors: 1,
    });
    expect(body.diagnosis.join(' ')).toContain('2 pending');
    expect(body.diagnosis.join(' ')).toContain('4 already processed');
    expect(h.ensureCourseraMappingTables).not.toHaveBeenCalled();
    expect(body.diagnosis.join(' ')).toMatch(/no current program assignment/i);
    expect(body.diagnosis.join(' ')).not.toMatch(/fully reconciled/i);
    expect(h.statementRaw).toHaveBeenCalledOnce();
    const [strings, ...params] = h.unprocessedRaw.mock.calls[0]!;
    const query = Prisma.sql(strings, ...params);
    expect(query.text).toMatch(/AND e\.organization_id = \$2/);
    expect(query.values).toEqual([EMAIL, ORG_ID]);
  });

  it('lets a super-admin read xAPI by email with no org filter when no in-org user exists', async () => {
    h.isSuperAdmin.mockResolvedValue(true);
    h.statementRaw.mockResolvedValue([{ count: BigInt(3), latest: null }]);
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    expect(h.listAllUsers).toHaveBeenCalledOnce();
    const [statement, ...bindings] = h.statementRaw.mock.calls[0]!;
    expect(Prisma.sql(statement, ...bindings).values).toEqual([EMAIL]);
    expect(await res.json()).toMatchObject({
      xapiActivity: { statementCount: 3, unprocessedCount: 0 },
    });
    const [strings, ...params] = h.unprocessedRaw.mock.calls[0]!;
    const query = Prisma.sql(strings, ...params);
    expect(query.values).toEqual([EMAIL]);
    expect(query.text).toMatch(/s\.organization_id = e\.organization_id/);
    expect(query.text).toMatch(/'unknown'/);
    expect(query.text).toMatch(/'unresolved-%'/);
    expect(query.text).not.toMatch(/organization_id = \$\d/);
  });

  it('distinguishes unavailable activity tables from zero pending events and never initializes them', async () => {
    h.findManyUsers.mockResolvedValue([member]);
    h.mappingRaw.mockRejectedValueOnce({ code: 'P2010', meta: { code: '42703' } });
    h.statementRaw.mockResolvedValue([{ count: BigInt(3), latest: null }]);
    h.unprocessedRaw.mockRejectedValueOnce({ code: 'P2010', meta: { code: '42P01' } });
    const response = await GET(request() as never);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.xapiActivity).toMatchObject({ statementCount: 3, review: null, unprocessedCount: null });
    expect(body.mappingUnavailable).toBe(true);
    expect(body.diagnosis.join(' ')).toContain('unavailable');
    expect(h.ensureCourseraMappingTables).not.toHaveBeenCalled();
  });

  it('does not hide unexpected event query failures as an empty report', async () => {
    h.isSuperAdmin.mockResolvedValue(true);
    h.unprocessedRaw.mockRejectedValueOnce({ code: 'P2010', meta: { code: '42501' } });
    expect((await GET(request() as never)).status).toBe(500);
  });

  it('reports a 95.14% average for 12 completed courses and two still in progress', async () => {
    h.findManyUsers.mockResolvedValue([member]);
    const progress = [...Array<number>(12).fill(100), 70, 62];
    h.getEnrollmentReports.mockResolvedValueOnce({
      elements: progress.map((overallProgress, i) => ({
        contentId: 'course-' + i, isCompleted: overallProgress === 100, overallProgress,
      })),
    });
    const body = await (await GET(request() as never)).json();
    expect(body.diagnosis.join(' ')).toContain('12 completed; average progress 95.14%');
  });

  it('averages Coursera percentages directly, without treating missing or invalid rows as zero', async () => {
    h.findManyUsers.mockResolvedValue([member]);
    const values = [100, 90.28, null, undefined, -1, 101, NaN, Infinity, '70'];
    const elements = values.map((overallProgress, i) => ({
      contentId: 'course-' + i, isCompleted: i === 0, overallProgress,
    }));
    h.getEnrollmentReports.mockResolvedValueOnce({ elements });
    h.getCourseGradebookReports.mockResolvedValue({ elements });
    const body = await (await GET(request() as never)).json();
    expect(body.diagnosis.join(' ')).toContain('1 completed; average progress 95.14%');
    for (const rows of [body.coursera.enrollmentReports, body.coursera.gradebookReports]) {
      expect(rows.map((r: { overallProgress: number | null }) => r.overallProgress))
        .toEqual([100, 90.28, null, null, null, null, null, null, null]);
    }
  });

  it('keeps 0 and 1 as percentage points and distinguishes an unavailable average from zero', async () => {
    h.findManyUsers.mockResolvedValue([member]);
    h.getEnrollmentReports.mockResolvedValueOnce({ elements: [{ overallProgress: 0 }, { overallProgress: 1 }] });
    const measured = await (await GET(request() as never)).json();
    expect(measured.diagnosis.join(' ')).toContain('average progress 0.5%');
    h.getEnrollmentReports.mockResolvedValueOnce({ elements: [{}, { overallProgress: -2 }] });
    const unknown = await (await GET(request() as never)).json();
    expect(unknown.diagnosis.join(' ')).toContain('average progress unavailable');
  });

  it('does not treat an incomplete short provider page as proof of absence', async () => {
    h.isSuperAdmin.mockResolvedValue(true);
    h.listAllUsers.mockResolvedValue({ elements: [], pagesFetched: 1, complete: false });
    const body = await (await GET(request() as never)).json();
    expect(body.coursera.foundInRoster).toBeNull();
    expect(body.diagnosis.join(' ')).toMatch(/incomplete/i);
    expect(body.diagnosis.join(' ')).not.toMatch(/not been added/i);
  });

  it('stays 200 when the Coursera roster throws', async () => {
    h.findManyUsers.mockResolvedValue([member]);
    h.listAllUsers.mockRejectedValue(new Error('b4b down'));
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.coursera.foundInRoster).toBeNull();
    expect(body.diagnosis.join(' ')).toMatch(/roster.*unavailable/i);
    expect(body.diagnosis.join(' ')).not.toContain('b4b down');
    expect(h.captureApiError).toHaveBeenCalled();
  });

  it('does not expose provider report errors or infer missing activity from failures', async () => {
    h.findManyUsers.mockResolvedValue([member]);
    h.listAllUsers.mockResolvedValue({ elements: [{ email: EMAIL }], pagesFetched: 1 });
    h.getEnrollmentReports.mockRejectedValue(new Error('private failure'));
    h.getCourseGradebookReports.mockRejectedValue(new Error('private failure'));
    const body = await (await GET(request() as never)).json();
    expect(body.diagnosis.join(' ')).toMatch(/reports.*unavailable/i);
    expect(body.diagnosis.join(' ')).not.toMatch(/private failure|no enrollmentReports/);
  });

  it('returns 500 when the tenant lookup throws', async () => {
    h.findManyUsers.mockRejectedValue(new Error('db down'));
    const res = await GET(request() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
