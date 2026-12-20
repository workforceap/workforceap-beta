// @vitest-environment node
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: vi.fn(), admin: vi.fn(), superAdmin: vi.fn(), actorOrg: vi.fn(), find: vi.fn(), roster: vi.fn(),
  aliases: vi.fn(), capture: vi.fn(), count: vi.fn(), providerOrg: vi.fn(),
}));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.user }));
vi.mock('@/lib/auth/roles', () => ({ isAdminInOrg: mocks.admin, isSuperAdmin: mocks.superAdmin }));
vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: mocks.actorOrg, getDefaultOrganizationId: mocks.providerOrg,
}));
vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: async (org: string, fn: (db: unknown) => unknown) => {
    expect(['a', 'b']).toContain(org);
    return fn({ user: { findMany: mocks.find, count: mocks.count } });
  },
}));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: mocks.capture }));
vi.mock('@/lib/coursera/b4bClient', () => ({ listAllUsers: mocks.roster, listUsers: mocks.roster }));
vi.mock('@/lib/coursera/resolveUserIdByEmail', () => ({ resolveUserIdsByCourseraEmails: mocks.aliases }));

import { GET } from '@/app/api/admin/coursera/reconcile/route';

const read = (params = '') => GET(new NextRequest('https://wap.example/api/admin/coursera/reconcile' + params));
const email = 'learner@example.org';
const portal = {
  id: 'student-a', fullName: 'Taylor', email, enrolledProgram: null, courseEnrollments: [],
  courseraEnrollmentApproved: false, courseProgress: [], _count: { courseEnrollments: 0 },
  courseraCourseProgress: [{
    courseraCourseId: 'Course~ABC', collectionId: null, programSlug: 'unassigned',
    completionTime: new Date('2026-12-16T17:00:00Z'), lastActivityTime: null,
    isRemovedFromProgram: false, lastSyncedAt: new Date('2026-12-19T18:00:00Z'), isCompleted: true, contractActive: null,
  }],
};
const learner = { id: 'provider-a', email, membershipState: 'MEMBER', membershipProgramIds: ['company', 'TpIlAogTQ8-SJQKIE8PP9w'] };

describe('Integration Health Center', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.user.mockResolvedValue({ id: 'admin-a' });
    mocks.admin.mockResolvedValue(true);
    mocks.actorOrg.mockResolvedValue('a');
    mocks.providerOrg.mockResolvedValue('a');
    mocks.find.mockResolvedValue([portal]);
    mocks.count.mockResolvedValue(1);
    mocks.roster.mockResolvedValue({ elements: [learner], paging: { total: 1 } });
    mocks.aliases.mockResolvedValue(new Map([[email, portal.id]]));
  });

  it('does not mark an active person synced merely because the email matches', async () => {
    const res = await read();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rows[0].status).toBe('missing-assignment');
    expect(body.rows[0].completed).toBe(1);
    expect(res.headers.get('cache-control')).toContain('no-store');
  });

  it('suppresses a previous organization’s program after transfer but preserves genuine legacy accounts', async () => {
    const ref = { ...portal, enrolledProgram: 'cybersecurity-professional-certificate-google' };
    mocks.find.mockResolvedValueOnce([{ ...ref, _count: { courseEnrollments: 1 } }])
      .mockResolvedValueOnce([ref]);
    const transferred = (await (await read()).json()).rows[0];
    expect(transferred).toMatchObject({ assignment: 'missing', status: 'missing-assignment', program: null });
    expect(transferred).not.toHaveProperty('_count');
    const legacy = (await (await read()).json()).rows[0];
    expect(legacy).toMatchObject({ assignment: 'legacy', status: 'unverified', program: expect.any(String) });
  });

  it('rejects unauthenticated, unscoped and non-admin requests before data access', async () => {
    mocks.user.mockResolvedValueOnce(null);
    expect((await read()).status).toBe(401);
    mocks.actorOrg.mockRejectedValueOnce(new Error('unresolved'));
    expect((await read()).status).toBe(403);
    mocks.admin.mockResolvedValueOnce(false);
    expect((await read()).status).toBe(403);
    expect(mocks.roster).not.toHaveBeenCalled();
    expect(mocks.find).not.toHaveBeenCalled();
  });

  it('isolates assignments, provider progress and identity links and never returns strangers', async () => {
    const alias = 'alias@school.example';
    mocks.roster.mockResolvedValue({ elements: [{ ...learner, email: alias }, { email: 'other@outside.example' }], paging: { total: 2 } });
    mocks.aliases.mockResolvedValue(new Map([[alias, portal.id]]));
    const body = await (await read()).json();
    expect(mocks.find).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organizationId: 'a', deletedAt: null }),
      select: expect.objectContaining({
        courseEnrollments: expect.objectContaining({ where: { organizationId: 'a' } }),
        courseraCourseProgress: expect.objectContaining({ where: { organizationId: 'a' } }),
      }),
    }));
    expect(mocks.aliases).toHaveBeenCalledWith([alias, 'other@outside.example'], { organizationId: 'a' });
    expect(body.rows).toHaveLength(1);
    expect(JSON.stringify(body)).not.toContain('@outside.example');
    expect(JSON.stringify(body)).not.toContain(alias);
  });

  it('does not query a different organization’s Business account or run on audit', async () => {
    mocks.actorOrg.mockResolvedValueOnce('b');
    expect((await (await read()).json()).coverage).toBe('unavailable');
    const audit = await GET(new NextRequest('https://wap.example/api/admin/coursera/reconcile', {
      headers: { 'x-workforceap-read-only-audit': '1' },
    }));
    expect((await audit.json()).coverage).toBe('unavailable');
    expect(mocks.roster).not.toHaveBeenCalled();
    expect(mocks.aliases).not.toHaveBeenCalled();
  });

  it('holds duplicate provider identities and conflicting address mappings for review', async () => {
    mocks.roster.mockResolvedValueOnce({ elements: [learner, { ...learner, id: 'second' }], paging: { total: 2 } });
    expect((await (await read()).json()).rows[0]).toMatchObject({ status: 'unverified', membership: 'conflict' });
    mocks.aliases.mockResolvedValue(new Map());
    expect((await (await read()).json()).rows[0].membership).toBe('conflict');
  });

  it('holds both learners when a provider account is reused across pages', async () => {
    const other = { ...portal, id: 'student-b', email: 'other@school.example' };
    mocks.find.mockResolvedValue([portal, other]);
    mocks.count.mockResolvedValue(2);
    mocks.roster.mockResolvedValueOnce({ elements: [learner], paging: { total: 2, next: 1 } })
      .mockResolvedValueOnce({ elements: [{ ...learner, email: other.email }], paging: { total: 2 } });
    mocks.aliases.mockResolvedValue(new Map([[email, portal.id], [other.email, other.id]]));
    const { rows } = await (await read()).json();
    expect(rows.map((r: { membership: string }) => r.membership)).toEqual(['conflict', 'conflict']);
  });

  it('checks imported addresses against the scoped identity, allowing verified aliases only', async () => {
    const externalEmail = 'former@school.example';
    mocks.find.mockResolvedValue([{ ...portal, courseraCourseProgress: [
      { ...portal.courseraCourseProgress[0], externalEmail },
    ] }]);
    for (const owner of ['different-learner', undefined, portal.id]) {
      const resolutions = new Map([[email, portal.id]]);
      if (owner) resolutions.set(externalEmail, owner);
      mocks.aliases.mockResolvedValue(resolutions);
      const body = await (await read()).json();
      expect(body.rows[0].membership).toBe(owner === portal.id ? 'confirmed' : 'conflict');
      expect(JSON.stringify(body)).not.toContain(externalEmail);
    }
    expect(mocks.find.mock.calls[0][0].select.courseraCourseProgress.select.externalEmail).toBe(true);
  });

  it('retains local evidence on malformed roster rows and provider binding failure', async () => {
    for (const row of [null, { email: 123 }, { ...learner, membershipProgramIds: [123] }, { fullName: {} }]) {
      mocks.roster.mockResolvedValueOnce({ elements: [row], paging: { total: 1 } });
      const response = await read();
      expect(response.status).toBe(502);
      expect((await response.json()).rows[0].completed).toBe(1);
    }
    mocks.providerOrg.mockRejectedValueOnce(new Error('org unavailable'));
    const response = await read();
    expect(response.status).toBe(502);
    expect((await response.json()).rows[0].completed).toBe(1);
    expect(mocks.roster).toHaveBeenCalledTimes(4);
  });

  it('keeps the prior total when a later page is empty or changes the reported size', async () => {
    for (const paging of [{}, { total: 1 }]) {
      mocks.roster.mockResolvedValueOnce({ elements: [learner], paging: { next: 1, total: 2 } })
        .mockResolvedValueOnce({ elements: [], paging });
      expect((await (await read()).json()).coverage).toBe('partial');
    }
  });

  it('rejects a skipped provider offset and a capped scan never claims complete coverage', async () => {
    mocks.roster.mockResolvedValueOnce({ elements: [learner], paging: { next: 42 } });
    expect((await (await read()).json()).coverage).toBe('partial');
    mocks.roster.mockImplementation(async ({ start }) => ({
      elements: [{ ...learner, email: 'user' + start + '@school.example' }], paging: { next: start + 1, total: 50 },
    }));
    expect((await (await read()).json()).coverage).toBe('partial');
    expect(mocks.roster).toHaveBeenCalledTimes(11);
  });

  it('keeps local progress and never echoes provider details on a failed lookup', async () => {
    mocks.roster.mockRejectedValue(new Error('SENTINEL_PRIVATE_UPSTREAM'));
    const result = await read();
    expect(result.status).toBe(502);
    const body = await result.json();
    expect(body.coverage).toBe('failed');
    expect(body.rows[0]).toMatchObject({ completed: 1, membership: 'unknown' });
    expect(JSON.stringify(body)).not.toContain('SENTINEL');
  });

  it('reports the full population and next batch, validating inputs before queries', async () => {
    for (const params of ['?cursor=-2', '?limit=1001', '?limit=1.5', '?cursor=NaN']) {
      expect((await read(params)).status).toBe(400);
    }
    expect(mocks.find).not.toHaveBeenCalled();
    mocks.count.mockResolvedValue(3);
    const body = await (await read('?limit=1&cursor=1')).json();
    expect(body).toMatchObject({ truncated: true, total: 3, nextCursor: '2' });
    expect(mocks.find).toHaveBeenCalledWith(expect.objectContaining({ skip: 1, take: 1 }));
  });

  it('limits unlinked discovery to authorized super-admins and the configured tenant', async () => {
    const params = '?unlinked=1&programId=company';
    expect((await read(params)).status).toBe(403);
    mocks.superAdmin.mockResolvedValue(true);
    mocks.actorOrg.mockResolvedValueOnce('b');
    expect((await read(params)).status).toBe(403);
    expect(mocks.roster).not.toHaveBeenCalled();
    mocks.roster.mockResolvedValue({ elements: [
      learner, { ...learner, email: 'review@school.example' },
      { ...learner, email: 'outside@school.example', membershipProgramIds: ['other'] },
    ], paging: { total: 3 } });
    const res = await read(params);
    expect(res.status).toBe(200);
    expect((await res.json()).rows).toEqual([{ email: 'review@school.example', fullName: null }]);
    expect(mocks.find).not.toHaveBeenCalled();
  });
});
