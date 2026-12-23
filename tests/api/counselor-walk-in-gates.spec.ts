// @vitest-environment node
/**
 * POST /api/counselor/sessions/walk-in leftover writes. Unsigned is 401
 * before invite. Non-staff is 403 before parse. Invalid JSON is 400 without
 * Auth. Missing firstName currently uses the first Zod message (pinned).
 * Invite metadata currently stamps walked_in_by as the caller (pinned).
 * Success currently interpolates the stored email (pinned). Throw currently
 * 500 `{ error: 'Internal server error' }` without echoing Auth. Auth
 * rollback stays in counselor-walk-in-email-match.spec.ts; 401/403 matrix
 * stays in staff-mutation-authz-matrix.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isCounselor: vi.fn(),
  isAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findMany: vi.fn(),
  findUnique: vi.fn(),
  create: vi.fn(),
  profileCreate: vi.fn(),
  counselorFind: vi.fn(),
  assignmentCreate: vi.fn(),
  invite: vi.fn(),
  createUser: vi.fn(),
  deleteUser: vi.fn(),
  stamp: vi.fn(),
  track: vi.fn(),
  audit: vi.fn(),
  event: vi.fn(),
  txClient: { value: null as unknown },
}));

vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/auth/server', () => ({ getUser: h.getUser }));
vi.mock('@/lib/auth/roles', () => ({
  isCounselor: h.isCounselor,
  isAdmin: h.isAdmin,
  isSuperAdmin: h.isSuperAdmin,
}));
vi.mock('@/lib/tenant/organization', () => ({ getActorOrganizationId: h.getActorOrganizationId }));
vi.mock('@/lib/tenant/withTenantScope', () => ({
  crossTenantOK: (fn: () => unknown) => fn(),
  withTenantScope: async (
    _org: string,
    fn: (db: { user: { create: (args: unknown) => unknown } }) => unknown,
    client?: unknown,
  ) => fn({ user: { create: (args: unknown) => h.create(args, client) } }),
}));
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: {
      findMany: h.findMany,
      findUnique: h.findUnique,
    },
    $transaction: async (fn: (tx: unknown) => unknown) => {
      const tx = {
        profile: { create: (args: unknown) => h.profileCreate(args, tx) },
        counselor: { findUnique: h.counselorFind },
        counselorAssignment: { create: h.assignmentCreate },
      };
      h.txClient.value = tx;
      return fn(tx);
    },
  },
}));
vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    auth: {
      admin: {
        inviteUserByEmail: h.invite,
        createUser: h.createUser,
        deleteUser: h.deleteUser,
      },
    },
  }),
}));
vi.mock('@/lib/auth/supabaseAdminUsers', () => ({ findSupabaseAuthUserByEmail: vi.fn() }));
vi.mock('@/lib/auth/provisionIntent', () => ({ stampCreatedAuthUserProvisionIntent: h.stamp }));
vi.mock('@/lib/events/track', () => ({ trackEvent: h.track }));
vi.mock('@/lib/audit', () => ({ auditLog: h.audit }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: h.event }));

const { POST } = await import('@/app/api/counselor/sessions/walk-in/route');

const COUNSELOR_ID = '550e8400-e29b-41d4-a716-446655440001';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/counselor/sessions/walk-in', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
  );
}

describe('POST /api/counselor/sessions/walk-in leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: COUNSELOR_ID });
    h.isCounselor.mockResolvedValue(true);
    h.isAdmin.mockResolvedValue(false);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findMany.mockResolvedValue([]);
    h.findUnique.mockResolvedValue(null);
    h.create.mockResolvedValue({ id: MEMBER_ID });
    h.profileCreate.mockResolvedValue({});
    h.counselorFind.mockResolvedValue({ id: 'counselor-row-a' });
    h.assignmentCreate.mockResolvedValue({});
    h.invite.mockResolvedValue({
      data: { user: { id: MEMBER_ID, email: 'pat.walker@example.test' } },
      error: null,
    });
    h.stamp.mockResolvedValue(undefined);
    h.track.mockResolvedValue(undefined);
    h.audit.mockResolvedValue(undefined);
    h.event.mockResolvedValue(undefined);
  });

  it('returns 401 before invite when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ firstName: 'Pat', email: 'pat.walker@example.test' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isCounselor).not.toHaveBeenCalled();
    expect(h.invite).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not staff', async () => {
    h.isCounselor.mockResolvedValue(false);
    const res = await post('not-json');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.invite).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 400 without Auth when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.invite).not.toHaveBeenCalled();
  });

  it('currently uses the first Zod message when firstName is missing', async () => {
    const res = await post({ email: 'pat.walker@example.test' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Required' });
    expect(h.invite).not.toHaveBeenCalled();
  });

  it('invites with walked_in_by as the caller and currently interpolates email', async () => {
    const res = await post({
      firstName: 'Pat',
      lastName: 'Walker',
      email: 'Pat.Walker@Example.TEST',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.memberId).toBe(MEMBER_ID);
    expect(body.email).toBe('pat.walker@example.test');
    expect(h.invite).toHaveBeenCalledWith(
      'pat.walker@example.test',
      expect.objectContaining({
        data: expect.objectContaining({
          full_name: 'Pat Walker',
          walked_in_by: COUNSELOR_ID,
        }),
      }),
    );
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: COUNSELOR_ID,
        action: 'counselor_walk_in_member_created',
        targetType: 'User',
        targetId: MEMBER_ID,
      }),
    );
  });

  it('returns 500 without Auth echo when the org lookup throws after invite', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getActorOrganizationId.mockRejectedValue(new Error('auth.internal:443'));
    const res = await post({ firstName: 'Pat', email: 'pat.walker@example.test' });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Internal server error' });
    expect(text).not.toContain('auth.internal');
    expect(h.invite).toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
