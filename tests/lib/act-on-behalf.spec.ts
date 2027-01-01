// @vitest-environment node
/**
 * In-office AI tools resolve a subject member through resolveActOnBehalf.
 * Every AI route mocks this helper, so the tenant/assignment matrix is not
 * covered there. A regression would let a counselor or foreign admin run
 * resume/cover-letter tools on a member they are not assigned to.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findUser: vi.fn(),
  findAssignment: vi.fn(),
  superAdmin: vi.fn(),
  admin: vi.fn(),
  adminInOrg: vi.fn(),
  profileRole: vi.fn(),
  assurance: vi.fn(),
  trust: vi.fn(),
  cookieGet: vi.fn(),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: { findUnique: mocks.findUser },
    counselorAssignment: { findFirst: mocks.findAssignment },
  },
}));
vi.mock('@/lib/auth/roles', () => ({
  isSuperAdmin: mocks.superAdmin,
  isAdmin: mocks.admin,
  isAdminInOrg: mocks.adminInOrg,
  getProfileRole: mocks.profileRole,
}));

vi.mock('@/lib/auth/server', () => ({
  createSupabaseServerClient: async () => ({ auth: { mfa: { getAuthenticatorAssuranceLevel: mocks.assurance } } }),
}));
vi.mock('@/lib/auth/mfaTrust', () => ({
  getAdminMfaTrustCookieName: () => 'wa_admin_mfa_trust',
  verifyAdminMfaTrustToken: mocks.trust,
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: mocks.cookieGet }),
  headers: async () => new Headers({ 'user-agent': 'fixture-agent', 'x-forwarded-for': '203.0.113.7' }),
}));

import { resolveActOnBehalf } from '@/lib/auth/actAsSubject';

const ACTOR = 'actor-1';
const MEMBER = 'member-1';
const ORG = 'org-a';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.findUser.mockImplementation(async ({ where }: { where: { id: string } }) => {
    if (where.id === ACTOR) return { fullName: 'Staff Actor' };
    if (where.id === MEMBER) return { id: MEMBER, organizationId: ORG };
    return null;
  });
  mocks.findAssignment.mockResolvedValue(null);
  mocks.superAdmin.mockResolvedValue(false);
  mocks.admin.mockResolvedValue(false);
  mocks.profileRole.mockResolvedValue('member');
  mocks.adminInOrg.mockResolvedValue(false);
  mocks.assurance.mockResolvedValue({ data: { currentLevel: 'aal1', nextLevel: 'aal2' }, error: null });
  mocks.trust.mockResolvedValue(false);
  mocks.cookieGet.mockReturnValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe('resolveActOnBehalf', () => {
  it.each([undefined, null, ACTOR])('treats %j as the actor running the tool on themselves', async (subject) => {
    const result = await resolveActOnBehalf(ACTOR, subject);
    expect(result).toEqual({
      ok: true,
      subjectUserId: ACTOR,
      isOnBehalf: false,
      actorUserId: ACTOR,
      actorName: 'Staff Actor',
    });
    expect(mocks.superAdmin).not.toHaveBeenCalled();
    expect(mocks.findAssignment).not.toHaveBeenCalled();
  });

  it('forbids a non-member from running a member AI tool on themselves', async () => {
    mocks.profileRole.mockResolvedValue('counselor');
    const result = await resolveActOnBehalf(ACTOR, undefined);
    expect(result).toEqual({ ok: false, status: 403, error: 'Member access required' });
  });

  it('lets a super admin run a member AI tool on themselves', async () => {
    mocks.profileRole.mockResolvedValue('admin');
    mocks.superAdmin.mockResolvedValue(true);
    const result = await resolveActOnBehalf(ACTOR, undefined);
    expect(result).toMatchObject({ ok: true, subjectUserId: ACTOR, isOnBehalf: false });
  });

  it('returns 404 for a missing or deleted subject before checking authority', async () => {
    mocks.findUser.mockImplementation(async ({ where }: { where: { id: string } }) => (
      where.id === ACTOR ? { fullName: 'Staff Actor' } : null
    ));
    const result = await resolveActOnBehalf(ACTOR, 'ghost');
    expect(result).toEqual({ ok: false, status: 404, error: 'Member not found' });
    expect(mocks.findUser).toHaveBeenCalledWith({
      where: { id: 'ghost', deletedAt: null },
      select: { id: true, organizationId: true },
    });
    expect(mocks.superAdmin).not.toHaveBeenCalled();
    expect(mocks.findAssignment).not.toHaveBeenCalled();
  });

  it('lets a super-admin act across tenants without an assignment', async () => {
    mocks.superAdmin.mockResolvedValue(true);
    mocks.admin.mockResolvedValue(true);
    const result = await resolveActOnBehalf(ACTOR, MEMBER);
    expect(result).toMatchObject({ ok: true, subjectUserId: MEMBER, isOnBehalf: true, actorUserId: ACTOR });
    expect(mocks.adminInOrg).not.toHaveBeenCalled();
    expect(mocks.findAssignment).not.toHaveBeenCalled();
  });

  it('lets a same-org admin act without an assignment', async () => {
    mocks.admin.mockResolvedValue(true);
    mocks.adminInOrg.mockImplementation(async (userId: string, orgId: string) => userId === ACTOR && orgId === ORG);
    const result = await resolveActOnBehalf(ACTOR, MEMBER);
    expect(result).toMatchObject({ ok: true, isOnBehalf: true, subjectUserId: MEMBER });
    expect(mocks.adminInOrg).toHaveBeenCalledWith(ACTOR, ORG);
    expect(mocks.findAssignment).not.toHaveBeenCalled();
  });

  it('rejects a foreign-org admin who is not the assigned counselor', async () => {
    mocks.admin.mockResolvedValue(true);
    mocks.adminInOrg.mockResolvedValue(false);
    const result = await resolveActOnBehalf(ACTOR, MEMBER);
    expect(result).toEqual({
      ok: false,
      status: 403,
      error: 'You are not authorized to run tools on behalf of this member.',
    });
    expect(mocks.findAssignment).toHaveBeenCalledWith({
      where: {
        memberId: MEMBER,
        active: true,
        counselor: { userId: ACTOR, active: true },
      },
      select: { id: true },
    });
  });

  it('lets an actively assigned counselor act on that member', async () => {
    mocks.findAssignment.mockResolvedValue({ id: 'assignment-1' });
    const result = await resolveActOnBehalf(ACTOR, MEMBER);
    expect(result).toMatchObject({
      ok: true,
      isOnBehalf: true,
      subjectUserId: MEMBER,
      actorName: 'Staff Actor',
    });
  });
});

describe('resolveActOnBehalf staff MFA (STAFF_MFA_ENFORCEMENT=1)', () => {
  beforeEach(() => {
    vi.stubEnv('STAFF_MFA_ENFORCEMENT', '1');
    mocks.findAssignment.mockResolvedValue({ id: 'assignment-1' });
  });

  it.each([undefined, null, ACTOR])('never asks a member self-call (%j) for staff MFA', async (subject) => {
    const result = await resolveActOnBehalf(ACTOR, subject);
    expect(result).toMatchObject({ ok: true, isOnBehalf: false, subjectUserId: ACTOR });
    expect(mocks.assurance).not.toHaveBeenCalled();
  });

  it('rejects an enrolled AAL1 actor with 403 MFA_REQUIRED before reading the subject', async () => {
    const result = await resolveActOnBehalf(ACTOR, MEMBER);
    expect(result).toEqual({ ok: false, status: 403, code: 'MFA_REQUIRED', error: 'MFA required' });
    expect(mocks.findUser).not.toHaveBeenCalled();
    expect(mocks.findAssignment).not.toHaveBeenCalled();
  });

  it('rejects an AAL1 actor with no factor with 403 MFA_SETUP_REQUIRED', async () => {
    mocks.assurance.mockResolvedValue({ data: { currentLevel: 'aal1', nextLevel: 'aal1' }, error: null });
    const result = await resolveActOnBehalf(ACTOR, MEMBER);
    expect(result).toMatchObject({ ok: false, status: 403, code: 'MFA_SETUP_REQUIRED' });
    expect(mocks.trust).not.toHaveBeenCalled();
  });

  it('allows an AAL2 actor through to the normal authority checks', async () => {
    mocks.assurance.mockResolvedValue({ data: { currentLevel: 'aal2', nextLevel: 'aal2' }, error: null });
    const result = await resolveActOnBehalf(ACTOR, MEMBER);
    expect(result).toMatchObject({ ok: true, isOnBehalf: true, subjectUserId: MEMBER });
    expect(mocks.findAssignment).toHaveBeenCalled();
  });

  it('still enforces assignment for an AAL2 actor', async () => {
    mocks.assurance.mockResolvedValue({ data: { currentLevel: 'aal2', nextLevel: 'aal2' }, error: null });
    mocks.findAssignment.mockResolvedValue(null);
    const result = await resolveActOnBehalf(ACTOR, MEMBER);
    expect(result).toMatchObject({ ok: false, status: 403 });
  });

  it('accepts an enrolled AAL1 actor with a valid trusted-device cookie', async () => {
    mocks.cookieGet.mockReturnValue({ value: 'trust-token' });
    mocks.trust.mockResolvedValue(true);
    const result = await resolveActOnBehalf(ACTOR, MEMBER);
    expect(result).toMatchObject({ ok: true, isOnBehalf: true });
    expect(mocks.trust).toHaveBeenCalledWith(expect.objectContaining({
      token: 'trust-token', userId: ACTOR, userAgent: 'fixture-agent',
    }));
  });

  it('fails closed when the trusted-device check throws', async () => {
    mocks.trust.mockRejectedValue(new Error('secret missing'));
    const result = await resolveActOnBehalf(ACTOR, MEMBER);
    expect(result).toMatchObject({ ok: false, status: 403, code: 'MFA_REQUIRED' });
  });

  it.each([
    ['throws', () => mocks.assurance.mockRejectedValue(new Error('unavailable'))],
    ['returns an error', () => mocks.assurance.mockResolvedValue({ data: null, error: { message: 'down' } })],
    ['returns an unknown level', () => mocks.assurance.mockResolvedValue({ data: { currentLevel: null, nextLevel: null }, error: null })],
  ])('returns 503 MFA_UNAVAILABLE when assurance %s', async (_label, arrange) => {
    arrange();
    const result = await resolveActOnBehalf(ACTOR, MEMBER);
    expect(result).toMatchObject({ ok: false, status: 503, code: 'MFA_UNAVAILABLE' });
    expect(mocks.findAssignment).not.toHaveBeenCalled();
  });

  it('skips the MFA check when enforcement is off', async () => {
    vi.stubEnv('STAFF_MFA_ENFORCEMENT', '0');
    const result = await resolveActOnBehalf(ACTOR, MEMBER);
    expect(result).toMatchObject({ ok: true, isOnBehalf: true });
    expect(mocks.assurance).not.toHaveBeenCalled();
  });
});
