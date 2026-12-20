// @vitest-environment node
/**
 * #2937 / #2939 / #2943: Coursera admin routes echoed raw upstream and
 * Supabase error text (B4B credentials, DB hosts, tokens) in their 500/502
 * bodies. Each failure must keep the detail in captureApiError and answer
 * with a fixed sentence.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const SENTINEL = 'UPSTREAM_SECRET_DB_TOKEN_5432';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  captureApiError: vi.fn(),
  seedCatalog: vi.fn(),
  seedB4B: vi.fn(),
  loadB4BContents: vi.fn(),
  listPrograms: vi.fn(),
  listAllUsers: vi.fn(),
  getBindingSuggestions: vi.fn(),
  inviteUserByEmail: vi.fn(),
  createUser: vi.fn(),
  deleteUser: vi.fn(),
  transaction: vi.fn(),
  getSupabaseAdmin: vi.fn(),
}));

vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/auth/roles', () => ({
  isAdmin: vi.fn(async () => true),
  isAdminInOrg: vi.fn(async () => true),
  isSuperAdmin: vi.fn(async () => true),
}));
vi.mock('@/lib/tenant/organization', () => ({ getActorOrganizationId: vi.fn(async () => 'org-a'), getDefaultOrganizationId: async () => 'org-a' }));
vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: async (_org: string, read: (db: unknown) => unknown) =>
    read({ user: { count: async () => 0, findMany: async () => [] } }),
  crossTenantOK: (fn: () => unknown) => fn(),
}));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: mocks.transaction,
    // add-to-wap refuses existing app emails and Auth ids before provisioning.
    user: { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null) },
  },
}));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: mocks.captureApiError }));
vi.mock('@/lib/audit', () => ({ auditLog: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: vi.fn(async () => undefined) }));
vi.mock('@/lib/coursera/seedCanonicalMappingsFromCatalog', () => ({ seedCanonicalMappingsFromCatalog: mocks.seedCatalog }));
vi.mock('@/lib/coursera/seedCanonicalMappingsFromB4B', () => ({ seedCanonicalMappingsFromB4B: mocks.seedB4B }));
vi.mock('@/lib/coursera/programContentsCache', () => ({ loadB4BContents: mocks.loadB4BContents }));
vi.mock('@/lib/coursera/b4bClient', () => ({ listPrograms: mocks.listPrograms, listAllUsers: mocks.listAllUsers, listUsers: mocks.listAllUsers }));
vi.mock('@/lib/coursera/b4bBindingSuggestions.server', () => ({ getBindingSuggestions: mocks.getBindingSuggestions }));
vi.mock('@/lib/coursera/b4bBindingSuggestions', () => ({ renderPatchHint: vi.fn(() => '') }));
vi.mock('@/lib/supabase-admin', () => ({ getSupabaseAdmin: mocks.getSupabaseAdmin }));
vi.mock('@/lib/coursera/courseKickoff', () => ({ maybeSendCourseKickoffEmail: vi.fn(async () => undefined) }));
vi.mock('@/lib/auth/passwordReset', () => ({ sendPasswordResetEmail: vi.fn(async () => undefined) }));
vi.mock('@/lib/coursera/csvImport.server', () => ({
  lockCourseraIdentityForAttachment: vi.fn(async () => undefined),
  promoteCsvProgressToCanonical: vi.fn(async () => ({ upserted: 0 })),
}));
vi.mock('@/lib/coursera/mapIdentityAndProgress.server', () => ({
  mapCourseraIdentityAndProgressInTransaction: vi.fn(async () => undefined),
}));
vi.mock('@/lib/member/courseEnrollmentAssignment', () => ({ upsertEquivalentCourseEnrollment: vi.fn() }));

import { POST as seedCatalog } from '@/app/api/admin/coursera/seed-canonical-mappings-from-catalog/route';
import { POST as seedB4B } from '@/app/api/admin/coursera/seed-canonical-mappings-from-b4b/route';
import { GET as b4bPrograms } from '@/app/api/admin/coursera/b4b-programs/route';
import { GET as b4bSuggestions } from '@/app/api/admin/coursera/b4b-bindings-suggestions/route';
import { GET as reconcile } from '@/app/api/admin/coursera/reconcile/route';
import { POST as addToWap } from '@/app/api/admin/coursera/reconcile/add-to-wap/route';

type Handler = (req: NextRequest) => Promise<Response>;
const asHandler = (fn: unknown) => fn as Handler;
const get = (path: string) => new NextRequest(`http://localhost${path}`);
const postJson = (path: string, body: unknown = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const upstream = () => new Error(`connect ECONNREFUSED db.internal:5432 ${SENTINEL}`);

async function expectSanitized(res: Response, status: number, body: Record<string, unknown>) {
  expect(res.status).toBe(status);
  const text = await res.text();
  expect(text).not.toContain(SENTINEL);
  expect(text).not.toContain('ECONNREFUSED');
  expect(JSON.parse(text)).toEqual(body);
  expect(mocks.captureApiError).toHaveBeenCalled();
  const captured = mocks.captureApiError.mock.calls.map((call) => String((call[0] as Error)?.message ?? call[0]));
  expect(captured.some((message) => message.includes(SENTINEL))).toBe(true);
}

const learner = { email: 'learner@example.com', externalId: 'ext-1', fullName: 'Learner One' };
const addBody = { email: learner.email, courseraExternalId: 'ext-1', programId: 'coursera-program-1' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.getUser.mockResolvedValue({ id: 'admin-1' });
  mocks.getSupabaseAdmin.mockReturnValue({
    auth: { admin: { inviteUserByEmail: mocks.inviteUserByEmail, createUser: mocks.createUser, deleteUser: mocks.deleteUser } },
  });
  mocks.listAllUsers.mockResolvedValue({ elements: [learner] });
  mocks.inviteUserByEmail.mockResolvedValue({ data: { user: { id: 'sb-user-1' } }, error: null });
  mocks.deleteUser.mockResolvedValue({ error: null });
});

describe('Coursera admin routes never echo upstream error text', () => {
  it('seed-canonical-mappings-from-catalog → 500 fixed sentence', async () => {
    mocks.seedCatalog.mockRejectedValue(upstream());
    const res = await asHandler(seedCatalog)(postJson('/api/admin/coursera/seed-canonical-mappings-from-catalog'));
    await expectSanitized(res, 500, { error: 'Seed canonical mappings failed' });
  });

  it('seed-canonical-mappings-from-b4b → 500 fixed sentence', async () => {
    mocks.loadB4BContents.mockResolvedValue([]);
    mocks.seedB4B.mockRejectedValue(upstream());
    const res = await asHandler(seedB4B)(postJson('/api/admin/coursera/seed-canonical-mappings-from-b4b'));
    await expectSanitized(res, 500, { error: 'Seed canonical mappings from B4B failed' });
  });

  it('b4b-programs → 502 fixed sentence', async () => {
    mocks.listPrograms.mockRejectedValue(upstream());
    const res = await asHandler(b4bPrograms)(get('/api/admin/coursera/b4b-programs'));
    await expectSanitized(res, 502, { ok: false, error: 'Unable to load Coursera B4B programs right now.' });
  });

  it('b4b-bindings-suggestions → 502 fixed sentence', async () => {
    mocks.getBindingSuggestions.mockRejectedValue(upstream());
    const res = await asHandler(b4bSuggestions)(get('/api/admin/coursera/b4b-bindings-suggestions'));
    await expectSanitized(res, 502, { error: 'Failed to compute B4B binding suggestions' });
  });

  it('reconcile → 502 fixed sentence on roster failure', async () => {
    mocks.listAllUsers.mockRejectedValue(upstream());
    const res = await asHandler(reconcile)(get('/api/admin/coursera/reconcile'));
    await expectSanitized(res, 502, { error: 'Coursera roster fetch failed' });
  });

  describe('reconcile/add-to-wap', () => {
    const call = () => asHandler(addToWap)(postJson('/api/admin/coursera/reconcile/add-to-wap', addBody));

    it('roster failure → 502 fixed sentence', async () => {
      mocks.listAllUsers.mockRejectedValue(upstream());
      await expectSanitized(await call(), 502, { error: 'Coursera roster fetch failed' });
    });

    it('Supabase createUser error → 400 fixed sentence', async () => {
      mocks.inviteUserByEmail.mockResolvedValue({ data: { user: null }, error: { message: 'smtp not configured' } });
      mocks.createUser.mockResolvedValue({ data: { user: null }, error: { message: `database error ${SENTINEL}` } });
      const res = await call();
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).not.toContain(SENTINEL);
      expect(JSON.parse(text)).toEqual({ error: 'Unable to create Supabase auth user' });
      expect(mocks.captureApiError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining(SENTINEL) }),
        expect.anything(),
      );
    });

    it('Supabase client throw → 500 fixed sentence', async () => {
      mocks.inviteUserByEmail.mockRejectedValue(upstream());
      await expectSanitized(await call(), 500, { error: 'Supabase auth user creation failed' });
    });

    it('WAP user transaction failure → 500 fixed sentence and rolls back the auth user', async () => {
      mocks.transaction.mockRejectedValue(upstream());
      await expectSanitized(await call(), 500, { error: 'Failed to create WAP user' });
      expect(mocks.deleteUser).toHaveBeenCalledWith('sb-user-1');
    });
  });
});
