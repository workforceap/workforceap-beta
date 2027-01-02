import { programSlugsEquivalent } from '@/lib/content/programSlug';

/**
 * Invite-accept org choice. Inviter tenant wins, then the request
 * host / x-wap-org-id resolver, then the default org as last resort.
 * Existing users keep their `users.organizationId` — never stamp over it.
 */

export function chooseInviteAcceptOrganizationId(
  inviterOrganizationId: string | null | undefined,
  requestOrganizationId: string | null | undefined,
  defaultOrganizationId: string,
): string {
  const inviter = inviterOrganizationId?.trim();
  if (inviter) return inviter;
  const fromRequest = requestOrganizationId?.trim();
  if (fromRequest) return fromRequest;
  return defaultOrganizationId;
}

export type InviteAcceptExistingAffiliationDecision = 'assign' | 'keep' | 'refuse';

export type InviteAcceptPartnerProvisioningDecision = 'skip' | 'link' | 'refuse';

/**
 * Partner invites must mint a `partner_users` row. `isPartner()` and the
 * partner layout only look at that row; stamping `profiles.role=partner`
 * without it traps the account off the member dashboard and off `/partner`.
 */
export function decideInviteAcceptPartnerProvisioning(args: {
  invitationRole: string;
  subgroupPartnerId: string | null | undefined;
}): InviteAcceptPartnerProvisioningDecision {
  if (args.invitationRole !== 'partner') return 'skip';
  return args.subgroupPartnerId ? 'link' : 'refuse';
}

/**
 * PartnerUser.userId is unique: one person is one partner. Admin partner-invite
 * already refuses a cross-tenant relink; public invite-accept must not silently
 * rewrite that exclusive row onto another partner at all.
 */
export function decideInviteAcceptExistingPartnerLink(args: {
  invitationRole: string;
  targetPartnerId: string | null;
  existingPartnerId: string | null;
}): InviteAcceptExistingAffiliationDecision {
  if (args.invitationRole !== 'partner' || !args.targetPartnerId) return 'keep';
  if (!args.existingPartnerId) return 'assign';
  return args.existingPartnerId === args.targetPartnerId ? 'keep' : 'refuse';
}

/**
 * Counselor.userId is unique. Accepting a counselor invite must not move an
 * existing counselor onto another partner (or off a partner) the way
 * `ensureCounselorRow` used to rewrite `partnerId`.
 */
export function decideInviteAcceptExistingCounselorLink(args: {
  invitationRole: string;
  targetPartnerId: string | null;
  existingCounselor: boolean;
  existingPartnerId: string | null;
}): InviteAcceptExistingAffiliationDecision {
  if (args.invitationRole !== 'counselor') return 'keep';
  if (!args.existingCounselor) return 'assign';
  return (args.existingPartnerId ?? null) === (args.targetPartnerId ?? null) ? 'keep' : 'refuse';
}

export type InviteAcceptExistingTenantDecision = 'accept' | 'refuse';

/**
 * Existing invitees keep `users.organizationId`, so a staff role takes
 * effect in that home tenant (`isAdmin` / `isCounselor` / `isPartner`).
 * A tenant admin must not promote a member of another organization.
 * Admin partner-invite already 409s this case at create time.
 */
export function decideInviteAcceptExistingTenant(args: {
  inviteeOrganizationId: string | null | undefined;
  inviterOrganizationId: string | null | undefined;
}): InviteAcceptExistingTenantDecision {
  const invitee = args.inviteeOrganizationId?.trim() ?? '';
  const inviter = args.inviterOrganizationId?.trim() ?? '';
  if (!invitee) return 'accept';
  if (!inviter) return 'refuse';
  return invitee === inviter ? 'accept' : 'refuse';
}

export class InviteAcceptWrongOrganizationError extends Error {
  readonly code = 'WRONG_ORGANIZATION';
  constructor() {
    super('WRONG_ORGANIZATION');
    this.name = 'InviteAcceptWrongOrganizationError';
  }
}

/** Fields written onto an existing invitee. Must never include organizationId. */
export function buildInviteAcceptExistingUserUpdate(fields: {
  fullName: string;
  email?: string;
  phone?: string | null;
  enrolledProgram?: string | null;
  enrolledAt?: Date | null;
}): {
  fullName: string;
  deletedAt: null;
  email?: string;
  phone?: string | null;
  enrolledProgram?: string;
  enrolledAt?: Date;
} {
  return {
    fullName: fields.fullName,
    deletedAt: null,
    ...(fields.email !== undefined ? { email: fields.email } : {}),
    ...(fields.phone !== undefined ? { phone: fields.phone } : {}),
    ...(fields.enrolledProgram ? { enrolledProgram: fields.enrolledProgram } : {}),
    ...(fields.enrolledAt ? { enrolledAt: fields.enrolledAt } : {}),
  };
}

/**
 * `profiles.role` is the privilege store for `super_admin` (seed and
 * `syncManagedUserRoles` never write that name into `user_roles`). Invite
 * accept must not replace a non-member profile with a different invitation
 * role — a Student invite to a super-admin email would otherwise lock the
 * operator out of admin/ops.
 */
export type InviteAcceptExistingProfileDecision = 'write' | 'keep' | 'refuse';

export class InviteAcceptExistingProfileError extends Error {
  readonly code = 'ALREADY_PRIVILEGED';
  constructor() {
    super('ALREADY_PRIVILEGED');
    this.name = 'InviteAcceptExistingProfileError';
  }
}

export function profileRoleForInvitation(role: string): string {
  return role === 'member' ? 'member' : role === 'counselor' ? 'counselor' : role;
}

export function decideInviteAcceptExistingProfileRole(
  existingProfileRole: string | null | undefined,
  invitationRole: string,
): InviteAcceptExistingProfileDecision {
  const existing = existingProfileRole?.trim().toLowerCase().replace(/\s+/g, '_') ?? '';
  const invited = profileRoleForInvitation(invitationRole);
  if (!existing || existing === 'member') return 'write';
  if (existing === invited) return 'keep';
  return 'refuse';
}

export type InviteAcceptExistingProgramDecision = 'assign' | 'keep' | 'refuse';

/**
 * Existing members already have an assignment. Invite-accept may create their
 * first CourseEnrollment; it must not restamp enrolledAt or switch programs.
 * Member self-enroll uses the same keep/refuse split (ALREADY_ENROLLED).
 */
export function decideInviteAcceptExistingProgram(args: {
  invitationRole: string;
  invitationProgramSlug: string | null;
  enrolledProgram: string | null;
  primaryProgramSlug: string | null;
}): InviteAcceptExistingProgramDecision {
  if (args.invitationRole !== 'member' || !args.invitationProgramSlug) return 'keep';
  const assigned = args.primaryProgramSlug ?? args.enrolledProgram;
  if (!assigned) return 'assign';
  return programSlugsEquivalent(assigned, args.invitationProgramSlug) ? 'keep' : 'refuse';
}
