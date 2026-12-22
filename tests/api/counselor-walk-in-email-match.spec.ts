// @vitest-environment node
import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  counselor: vi.fn(),
  admin: vi.fn(),
  superAdmin: vi.fn(),
  org: vi.fn(),
  findMany: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  deleteMany: vi.fn(),
  profileCreate: vi.fn(),
  counselorFind: vi.fn(),
  assignmentCreate: vi.fn(),
  invite: vi.fn(),
  createUser: vi.fn(),
  deleteUser: vi.fn(),
  findAuthByEmail: vi.fn(),
  stamp: vi.fn(),
  track: vi.fn(),
  audit: vi.fn(),
  event: vi.fn(),
  txClient: { value: null as unknown },
}));

vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.user }));
vi.mock('@/lib/auth/roles', () => ({
  isCounselor: mocks.counselor,
  isAdmin: mocks.admin,
  isSuperAdmin: mocks.superAdmin,
}));
vi.mock('@/lib/tenant/organization', () => ({ getActorOrganizationId: mocks.org }));
vi.mock('@/lib/tenant/withTenantScope', () => ({
  crossTenantOK: (fn: () => unknown) => fn(),
  // Records which client the scoped User.create ran on so tests can prove it
  // shares the provisioning transaction with the profile write.
  withTenantScope: async (
    _org: string,
    fn: (db: { user: { create: (args: unknown) => unknown } }) => unknown,
    client?: unknown,
  ) => fn({ user: { create: (args: unknown) => mocks.create(args, client) } }),
}));
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: {
      findMany: mocks.findMany,
      findUnique: mocks.findUnique,
      update: mocks.update,
      deleteMany: mocks.deleteMany,
    },
    $transaction: async (fn: (tx: unknown) => unknown) => {
      const tx = {
        profile: { create: (args: unknown) => mocks.profileCreate(args, tx) },
        counselor: { findUnique: mocks.counselorFind },
        counselorAssignment: { create: mocks.assignmentCreate },
      };
      mocks.txClient.value = tx;
      return fn(tx);
    },
  },
}));
vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    auth: {
      admin: {
        inviteUserByEmail: mocks.invite,
        createUser: mocks.createUser,
        deleteUser: mocks.deleteUser,
      },
    },
  }),
}));
vi.mock('@/lib/auth/supabaseAdminUsers', () => ({ findSupabaseAuthUserByEmail: mocks.findAuthByEmail }));
vi.mock('@/lib/auth/provisionIntent', () => ({ stampCreatedAuthUserProvisionIntent: mocks.stamp }));
vi.mock('@/lib/events/track', () => ({ trackEvent: mocks.track }));
vi.mock('@/lib/audit', () => ({ auditLog: mocks.audit }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: mocks.event }));

import { POST } from '@/app/api/counselor/sessions/walk-in/route';

const MIXED_CASE_EMAIL = 'Member@School.org';
const NORMALIZED_EMAIL = 'member@school.org';
const EXISTING_AUTH_ID = 'existing-auth-id';

function request(email = MIXED_CASE_EMAIL) {
  return new Request('http://localhost/api/counselor/sessions/walk-in', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ firstName: 'Pat', lastName: 'Walker', email }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.user.mockResolvedValue({ id: 'counselor-a' });
  mocks.counselor.mockResolvedValue(true);
  mocks.admin.mockResolvedValue(false);
  mocks.superAdmin.mockResolvedValue(false);
  mocks.org.mockResolvedValue('org-a');
  mocks.findMany.mockResolvedValue([]);
  mocks.findUnique.mockResolvedValue(null);
  mocks.update.mockResolvedValue({});
  mocks.create.mockResolvedValue({ id: 'walk-in-new' });
  mocks.profileCreate.mockResolvedValue({});
  mocks.counselorFind.mockResolvedValue({ id: 'counselor-row-a' });
  mocks.assignmentCreate.mockResolvedValue({});
  mocks.invite.mockResolvedValue({ data: { user: { id: 'walk-in-new', email: NORMALIZED_EMAIL } }, error: null });
  mocks.findAuthByEmail.mockResolvedValue({ id: EXISTING_AUTH_ID, email: MIXED_CASE_EMAIL });
  mocks.deleteUser.mockResolvedValue({});
  mocks.stamp.mockResolvedValue(undefined);
  mocks.track.mockResolvedValue(undefined);
  mocks.audit.mockResolvedValue(undefined);
  mocks.event.mockResolvedValue(undefined);
});

describe('walk-in email identity matching', () => {
  it('does not delete auth when an active member is stored with different casing', async () => {
    mocks.findMany.mockResolvedValueOnce([
      { id: EXISTING_AUTH_ID, email: MIXED_CASE_EMAIL, deletedAt: null },
    ]);
    mocks.invite.mockResolvedValue({
      data: { user: null },
      error: { message: 'A user with this email address has already been registered', code: 'user_already_exists' },
    });

    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'A member with this email already exists.',
      existingMemberId: EXISTING_AUTH_ID,
    });
    expect(mocks.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { email: { equals: NORMALIZED_EMAIL, mode: 'insensitive' } },
      select: { id: true, email: true, deletedAt: true },
      take: 25,
    });
    expect(mocks.invite).not.toHaveBeenCalled();
    expect(mocks.findAuthByEmail).not.toHaveBeenCalled();
    expect(mocks.deleteUser).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('prefers an active mixed-case row over a deleted ILIKE candidate', async () => {
    mocks.findMany.mockResolvedValueOnce([
      { id: 'deleted-same-mailbox', email: 'MEMBER@school.org', deletedAt: new Date('2026-01-01') },
      { id: EXISTING_AUTH_ID, email: MIXED_CASE_EMAIL, deletedAt: null },
    ]);

    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ existingMemberId: EXISTING_AUTH_ID });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('does not treat an ILIKE wildcard collision as the same member', async () => {
    mocks.findMany.mockResolvedValueOnce([
      { id: 'other-person', email: 'mrjohnson@school.org', deletedAt: null },
    ]);

    const response = await POST(request('m_johnson@school.org'));
    expect(response.status).toBe(200);
    expect(mocks.invite).toHaveBeenCalledExactlyOnceWith(
      'm_johnson@school.org',
      expect.objectContaining({ data: expect.objectContaining({ walked_in_by: 'counselor-a' }) }),
    );
    expect(mocks.deleteUser).not.toHaveBeenCalled();
    expect(mocks.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ email: 'm_johnson@school.org', organizationId: 'org-a' }),
    }, expect.anything());
  });

  it('frees a deleted mixed-case row and re-invites when that Auth id is still the User primary key', async () => {
    mocks.findMany.mockResolvedValueOnce([
      { id: EXISTING_AUTH_ID, email: MIXED_CASE_EMAIL, deletedAt: new Date('2026-01-01') },
    ]);
    mocks.findUnique.mockResolvedValueOnce({
      id: EXISTING_AUTH_ID,
      deletedAt: new Date('2026-01-01'),
    });
    mocks.invite
      .mockResolvedValueOnce({
        data: { user: null },
        error: { message: 'already registered', code: 'user_already_exists' },
      })
      .mockResolvedValueOnce({ data: { user: { id: 'walk-in-new', email: NORMALIZED_EMAIL } }, error: null });

    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: EXISTING_AUTH_ID },
      data: { email: expect.stringMatching(/^deleted_existing-auth-id_\d+_member@school\.org@deleted\.invalid$/) },
    });
    expect(mocks.findAuthByEmail).toHaveBeenCalledExactlyOnceWith(expect.anything(), NORMALIZED_EMAIL);
    expect(mocks.deleteUser).toHaveBeenCalledExactlyOnceWith(EXISTING_AUTH_ID);
    expect(mocks.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ id: 'walk-in-new', email: NORMALIZED_EMAIL }),
    }, expect.anything());
  });

  it('adopts leftover Auth when invite collides and no User row claims that id yet', async () => {
    mocks.invite.mockResolvedValue({
      data: { user: null },
      error: { message: 'already registered', code: 'user_already_exists' },
    });

    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      memberId: EXISTING_AUTH_ID,
      email: MIXED_CASE_EMAIL,
    });
    expect(mocks.findAuthByEmail).toHaveBeenCalledExactlyOnceWith(expect.anything(), NORMALIZED_EMAIL);
    expect(mocks.findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { id: EXISTING_AUTH_ID },
      select: { id: true, deletedAt: true },
    });
    expect(mocks.deleteUser).not.toHaveBeenCalled();
    expect(mocks.invite).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ id: EXISTING_AUTH_ID, email: NORMALIZED_EMAIL }),
    }, expect.anything());
  });

  it('does not delete auth when invite collides with an active member under a different app email', async () => {
    mocks.invite.mockResolvedValue({
      data: { user: null },
      error: { message: 'already registered', code: 'user_already_exists' },
    });
    mocks.findUnique.mockResolvedValueOnce({ id: EXISTING_AUTH_ID, deletedAt: null });

    const response = await POST(request('alice.new@school.org'));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'A member with this email already exists.',
      existingMemberId: EXISTING_AUTH_ID,
    });
    expect(mocks.findAuthByEmail).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'alice.new@school.org');
    expect(mocks.findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { id: EXISTING_AUTH_ID },
      select: { id: true, deletedAt: true },
    });
    expect(mocks.deleteUser).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('fails closed when the auth-id claim lookup cannot run', async () => {
    mocks.invite.mockResolvedValue({
      data: { user: null },
      error: { message: 'already registered', code: 'user_already_exists' },
    });
    mocks.findUnique.mockRejectedValueOnce(new Error('db unavailable'));

    const response = await POST(request('alice.new@school.org'));
    expect(response.status).toBe(500);
    expect(mocks.deleteUser).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('does not delete auth when a concurrent walk-in already claimed the Auth id', async () => {
    mocks.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['id'] },
      }),
    );
    mocks.findUnique.mockResolvedValueOnce({ id: 'walk-in-new', deletedAt: null });

    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'A member with this email already exists.',
      existingMemberId: 'walk-in-new',
    });
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('refuses Auth cleanup on a primary-key collision even when the claim lookup is empty', async () => {
    mocks.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['users_pkey'] },
      }),
    );

    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'A member with this email already exists.',
      existingMemberId: 'walk-in-new',
    });
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('creates the User row on the same transaction client as the profile', async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(mocks.txClient.value).not.toBeNull();
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(
      { data: expect.objectContaining({ id: 'walk-in-new', organizationId: 'org-a' }) },
      mocks.txClient.value,
    );
    expect(mocks.profileCreate).toHaveBeenCalledExactlyOnceWith(
      { data: { userId: 'walk-in-new' } },
      mocks.txClient.value,
    );
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('keeps a concurrent sibling\'s member and Auth when the rolled-back profile write fails', async () => {
    mocks.profileCreate.mockRejectedValueOnce(new Error('deadlock detected'));
    mocks.findUnique.mockResolvedValueOnce({ id: 'walk-in-new', deletedAt: null });

    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to provision member account' });
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('keeps invite-created Auth when the provision transaction rolls back and no row claims the id yet', async () => {
    mocks.profileCreate.mockRejectedValueOnce(new Error('connection reset'));

    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to provision member account' });
    expect(mocks.findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'walk-in-new' },
      select: { id: true, deletedAt: true },
    });
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('does not delete Auth when invite succeeds with an existing unconfirmed user and provisioning then fails', async () => {
    mocks.invite.mockResolvedValue({
      data: { user: { id: EXISTING_AUTH_ID, email: NORMALIZED_EMAIL } },
      error: null,
    });
    mocks.profileCreate.mockRejectedValueOnce(new Error('connection reset'));

    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(mocks.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ id: EXISTING_AUTH_ID, email: NORMALIZED_EMAIL }),
    }, expect.anything());
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('fails closed after a rolled-back profile write when the claim lookup cannot run', async () => {
    mocks.profileCreate.mockRejectedValueOnce(new Error('connection reset'));
    mocks.findUnique.mockRejectedValueOnce(new Error('db unavailable'));

    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('never deletes adopted Auth when provisioning fails before a sibling commits', async () => {
    mocks.invite.mockResolvedValue({
      data: { user: null },
      error: { message: 'already registered', code: 'user_already_exists' },
    });
    mocks.profileCreate.mockRejectedValueOnce(new Error('connection reset'));

    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(mocks.findUnique).toHaveBeenCalledTimes(2);
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('never deletes adopted Auth on an email collision', async () => {
    mocks.invite.mockResolvedValue({
      data: { user: null },
      error: { message: 'already registered', code: 'user_already_exists' },
    });
    mocks.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['email'] },
      }),
    );

    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('keeps invite-returned Auth on an email collision with a different member', async () => {
    mocks.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['email'] },
      }),
    );

    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('deletes unused createUser Auth on an email collision with a different member', async () => {
    mocks.invite.mockResolvedValue({
      data: { user: null },
      error: { message: 'Invite not enabled', code: 'invite_not_enabled' },
    });
    mocks.createUser.mockResolvedValue({
      data: { user: { id: 'walk-in-new', email: NORMALIZED_EMAIL } },
      error: null,
    });
    mocks.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['email'] },
      }),
    );

    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.deleteUser).toHaveBeenCalledExactlyOnceWith('walk-in-new');
  });

  it('fails closed on a non-unique create error when the claim lookup cannot run', async () => {
    mocks.create.mockRejectedValueOnce(new Error('db timeout'));
    mocks.findUnique.mockRejectedValueOnce(new Error('db unavailable'));

    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('does not delete Auth when a concurrent sibling already claimed the id after a non-unique create error', async () => {
    mocks.create.mockRejectedValueOnce(new Error('db timeout'));
    mocks.findUnique.mockResolvedValueOnce({ id: 'walk-in-new', deletedAt: null });

    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('keeps invite-created Auth when User.create never landed and no row claims the id yet', async () => {
    mocks.create.mockRejectedValueOnce(new Error('db timeout'));

    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.deleteUser).not.toHaveBeenCalled();
  });

  it('releases unused Auth minted by createUser when the provision transaction rolls back and no row claims the id', async () => {
    mocks.invite.mockResolvedValue({
      data: { user: null },
      error: { message: 'Invite not enabled', code: 'invite_not_enabled' },
    });
    mocks.createUser.mockResolvedValue({
      data: { user: { id: 'walk-in-new', email: NORMALIZED_EMAIL } },
      error: null,
    });
    mocks.profileCreate.mockRejectedValueOnce(new Error('connection reset'));

    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(mocks.createUser).toHaveBeenCalledOnce();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.deleteUser).toHaveBeenCalledExactlyOnceWith('walk-in-new');
  });

  it('releases unused Auth minted by createUser when User.create never landed and no row claims the id', async () => {
    mocks.invite.mockResolvedValue({
      data: { user: null },
      error: { message: 'Invite not enabled', code: 'invite_not_enabled' },
    });
    mocks.createUser.mockResolvedValue({
      data: { user: { id: 'walk-in-new', email: NORMALIZED_EMAIL } },
      error: null,
    });
    mocks.create.mockRejectedValueOnce(new Error('db timeout'));

    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(mocks.createUser).toHaveBeenCalledOnce();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.deleteUser).toHaveBeenCalledExactlyOnceWith('walk-in-new');
  });
});
