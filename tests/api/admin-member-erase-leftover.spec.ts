// @vitest-environment node
/**
 * POST /api/admin/members/[id]/erase leftover hours identity (#3067).
 * Unsigned is 401 before SQL. Non-admin is 403 before org. Currently still
 * parses JSON after the admin check (pinned leftover). Anonymize currently
 * still deletes readings for the target id, not the caller. Throw currently
 * still echoes upstream text (pinned leftover). Snapshot order stays in
 * admin-member-erase.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  profileUpdateMany: vi.fn(),
  snapshotDeleteMany: vi.fn(),
  queryRaw: vi.fn(),
  agreementUpdateMany: vi.fn(),
  deleteUserStorageObjects: vi.fn(),
  disableAuthUserForSoftDelete: vi.fn(),
  deleteSupabaseAuthUser: vi.fn(),
  logCronRun: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
      }),
  },
}));
vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: (request: Request, context: unknown) => Promise<Response>) => handler,
}));
vi.mock('@/lib/auth/server', () => ({
  getUser: h.getUser,
  resolveAuthGucContext: vi.fn(async () => ({ userId: null, orgId: null, role: 'anonymous' })),
}));
vi.mock('@/lib/auth/roles', () => ({
  isAdmin: h.isAdmin,
  isSuperAdmin: h.isSuperAdmin,
}));
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ __tx: true })),
  },
}));
vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));
vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn((_orgId: string, fn: (db: unknown) => Promise<unknown>) =>
    fn({
      user: { findFirst: h.findFirst, update: h.update, delete: h.remove },
      profile: { updateMany: h.profileUpdateMany },
      courseraLearningHoursSnapshot: { deleteMany: h.snapshotDeleteMany },
      $queryRaw: h.queryRaw,
      enrollmentAgreementSubmission: { updateMany: h.agreementUpdateMany },
    }),
  ),
}));
vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: vi.fn(() => ({ auth: { admin: {} } })),
}));
vi.mock('@/lib/admin/authUserLifecycle', () => ({
  disableAuthUserForSoftDelete: h.disableAuthUserForSoftDelete,
}));
vi.mock('@/lib/gdpr/deleteAuthUser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/gdpr/deleteAuthUser')>();
  return { ...actual, deleteSupabaseAuthUser: h.deleteSupabaseAuthUser };
});
vi.mock('@/lib/admin/logCronRun', () => ({ logCronRun: h.logCronRun }));
vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  auditRequestMeta: vi.fn(() => ({})),
  logAuditEvent: h.logAuditEvent,
}));
vi.mock('@/lib/gdpr/deleteUserStorage', () => ({
  ACCOUNT_STORAGE_DELETE_FAILED:
    'Stored files could not be deleted. Account was not erased. Please try again or contact support.',
  MEMBER_RESUME_BUCKET: 'member-resumes',
  MEMBER_FILES_BUCKET: 'member-files',
  deleteUserStorageObjects: h.deleteUserStorageObjects,
}));

const { POST } = await import('@/app/api/admin/members/[id]/erase/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-4466554400aa';
const MEMBER_ID = '550e8400-e29b-41d4-a716-4466554400bb';

function eraseReq(body?: unknown) {
  return new Request(`http://localhost/api/admin/members/${MEMBER_ID}/erase`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const params = { params: Promise.resolve({ id: MEMBER_ID }) };

describe('POST /api/admin/members/[id]/erase leftover hours identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID, email: 'admin@example.test' });
    h.isAdmin.mockResolvedValue(true);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue('org-1');
    h.findFirst.mockResolvedValue({
      id: MEMBER_ID,
      email: 'member@example.test',
      deletedAt: null,
      profile: { role: 'member', resumeOriginalPath: null, resumeEnhancedPath: null },
      userRoles: [],
      userCertifications: [],
      courseEnrollments: [{ id: 'enr-1' }],
      subgroupsLed: [],
      subgroupsCreated: [],
      billingPacketsSigned: [],
    });
    h.update.mockResolvedValue({ id: MEMBER_ID });
    h.profileUpdateMany.mockResolvedValue({ count: 1 });
    h.snapshotDeleteMany.mockResolvedValue({ count: 3 });
    h.queryRaw.mockResolvedValue([{ present: false }]);
    h.agreementUpdateMany.mockResolvedValue({ count: 0 });
    h.deleteUserStorageObjects.mockResolvedValue({ ok: true, deleted: [] });
    h.disableAuthUserForSoftDelete.mockResolvedValue({ ok: true, alreadyMissing: false });
    h.deleteSupabaseAuthUser.mockResolvedValue({ error: null });
    h.logCronRun.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(eraseReq(), params);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.snapshotDeleteMany).not.toHaveBeenCalled();
  });

  it('returns 403 before org when the caller is not admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await POST(eraseReq(), params);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden: admin access required' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.snapshotDeleteMany).not.toHaveBeenCalled();
  });

  it('currently still parses JSON after the admin check', async () => {
    const res = await POST(eraseReq({ force: false }), params);
    expect(res.status).toBe(200);
    expect(h.isAdmin).toHaveBeenCalled();
    expect(h.getActorOrganizationId).toHaveBeenCalled();
  });

  it('deletes Coursera hours readings for the target id, not the caller', async () => {
    const res = await POST(eraseReq(), params);
    expect(res.status).toBe(200);
    expect(h.snapshotDeleteMany).toHaveBeenCalledExactlyOnceWith({ where: { userId: MEMBER_ID } });
    expect(JSON.stringify(h.snapshotDeleteMany.mock.calls)).not.toContain(ADMIN_ID);
  });

  it('currently still echoes upstream text when the hours delete throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.snapshotDeleteMany.mockRejectedValue(new Error('db.internal:5432'));
    const res = await POST(eraseReq(), params);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'db.internal:5432' });
    expect(text).toContain('db.internal');
    spy.mockRestore();
  });
});
