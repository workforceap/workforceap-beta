import { after, NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db/prisma';
import { readJsonObjectBody } from '@/lib/api/readJsonBody';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { sendInvitationAcceptedEmail } from '@/lib/email';
import { getDefaultOrganizationId } from '@/lib/tenant/organization';
import { tryResolveOrgFromRequest } from '@/lib/tenant/resolveOrgFromRequest';
import {
  buildInviteAcceptExistingUserUpdate,
  chooseInviteAcceptOrganizationId,
  decideInviteAcceptExistingCounselorLink,
  decideInviteAcceptExistingPartnerLink,
  decideInviteAcceptPartnerProvisioning,
  decideInviteAcceptExistingProfileRole,
  decideInviteAcceptExistingTenant,
  InviteAcceptExistingProfileError,
  InviteAcceptWrongOrganizationError,
  profileRoleForInvitation,
  decideInviteAcceptExistingProgram,
} from '@/lib/invitations/resolveInviteAcceptOrg';
import { invitationRoleLabel, inviteAcceptLoginRedirect } from '@/lib/invitations/inviteRoleLabels';
import { checkInviteAcceptRateLimit } from '@/lib/rate-limit';
import { getClientIpFromRequest } from '@/lib/http/clientIp';
import { getUser } from '@/lib/auth/server';
import { stampCreatedAuthUserProvisionIntent } from '@/lib/auth/provisionIntent';
import { Prisma, type InvitationRole } from '@prisma/client';
import {
  claimPendingInvitationForAccept,
  InvitationClaimError,
} from './_invitationClaim';
import {
  CURRICULUM_MIGRATION_PENDING_CODE,
  CURRICULUM_MIGRATION_PENDING_MESSAGE,
  isCurriculumMigrationPending,
} from '@/lib/content/programs';
import { activeCurriculumVersion } from '@/lib/member/curriculumAssignment';
import { canonicalizeProgramSlug } from '@/lib/content/programSlug';
import { upsertEquivalentCourseEnrollment } from '@/lib/member/courseEnrollmentAssignment';
import { ensureSelfServeCounselorAssigned } from '@/lib/counselor/autoAssign';
import {
  EXACT_EMAIL_CANDIDATE_LIMIT,
  pickExactEmailMatch,
} from '@/lib/db/exactEmailMatch';

import { withApiGuc } from '@/lib/db/withRequestGuc';
import { crossTenantOK } from '@/lib/tenant/withTenantScope';

type InviteTx = Prisma.TransactionClient;
type AuthCreateResult = Awaited<ReturnType<ReturnType<typeof getSupabaseAdmin>['auth']['admin']['createUser']>>;
type AcceptInvitation = {
  id: string;
  email: string;
  role: InvitationRole;
  invitedById: string;
  subgroupId: string | null;
  partnerId: string | null;
  counselorAffiliation: string | null;
  programSlug: string | null;
  status: string;
  expiresAt: Date;
};

function refuseExistingProfileRole() {
  return NextResponse.json(
    {
      error:
        'This account already has a staff role. An administrator has to change it; this invitation cannot replace it.',
      code: 'ALREADY_PRIVILEGED',
    },
    { status: 409 },
  );
}

function refuseWrongOrganization() {
  return NextResponse.json(
    {
      error:
        'This account already belongs to another organization. An administrator has to move it; this invitation cannot.',
      code: 'WRONG_ORGANIZATION',
    },
    { status: 409 },
  );
}

async function assertInviteAcceptProfileRole(
  tx: InviteTx,
  userId: string,
  invitationRole: InvitationRole,
): Promise<'write' | 'keep'> {
  const profile = await tx.profile.findFirst({
    where: { userId },
    select: { role: true },
  });
  const decision = decideInviteAcceptExistingProfileRole(profile?.role, invitationRole);
  if (decision === 'refuse') throw new InviteAcceptExistingProfileError();
  return decision;
}

class InviteAcceptAlreadyEnrolledError extends Error {
  readonly code = 'ALREADY_ENROLLED' as const;
}

/** Live assignment inside the accept transaction — not the pre-Auth email snapshot. */
async function loadInviteAcceptProgramAssignment(tx: InviteTx, userId: string) {
  // Serialize with admin/counselor program assignment, which updates this
  // `users` row. An unlocked read at transaction start loses a concurrent
  // assignment that commits before this transaction's later enrolledProgram
  // write (PostgreSQL READ COMMITTED). Zero rows is a new-user setup: nothing
  // to lock, and staff cannot assign a member who does not exist yet.
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
  const existingById = await tx.user.findFirst({
    where: { id: userId },
    select: {
      organizationId: true,
      enrolledProgram: true,
      courseEnrollments: { where: { isPrimary: true }, take: 1, select: { programSlug: true } },
    },
  });
  return {
    organizationId: existingById?.organizationId ?? null,
    enrolledProgram: existingById?.enrolledProgram ?? null,
    primaryProgramSlug: existingById?.courseEnrollments?.[0]?.programSlug ?? null,
  };
}

async function assertInviteAcceptExistingTenant(
  tx: InviteTx,
  inviteeOrganizationId: string | null,
  invitedById: string,
) {
  if (!inviteeOrganizationId) return;
  const inviter = await tx.user.findUnique({
    where: { id: invitedById },
    select: { organizationId: true },
  });
  if (
    decideInviteAcceptExistingTenant({
      inviteeOrganizationId,
      inviterOrganizationId: inviter?.organizationId,
    }) === 'refuse'
  ) {
    throw new InviteAcceptWrongOrganizationError();
  }
}

const inviteAcceptExistingUserSelect = {
  id: true,
  fullName: true,
  email: true,
  enrolledProgram: true,
  courseEnrollments: { where: { isPrimary: true }, take: 1, select: { programSlug: true } },
} as const;

/**
 * Admin invite storage lowercases the address; `users.email` still has mixed-case
 * rows (`ensureAppUserProvisioned` copies Auth email as-is). Exact equality misses
 * those members and sends them through the new-user setup path.
 */
async function findExistingUserByInviteEmail(tx: InviteTx, inviteEmail: string) {
  const candidates = await tx.user.findMany({
    where: { email: { equals: inviteEmail, mode: 'insensitive' } },
    select: inviteAcceptExistingUserSelect,
    take: EXACT_EMAIL_CANDIDATE_LIMIT,
  });
  return pickExactEmailMatch(candidates, inviteEmail);
}

async function ensureProfileRow(
  tx: InviteTx,
  userId: string,
  data: {
    role: string;
    preserveExistingRole?: boolean;
    profilePhone?: string | null;
    consentTerms?: boolean;
    consentCommunications?: boolean;
  }
) {
  // Some deployed DBs are missing Prisma's non-PK unique indexes (for example
  // profiles.user_id), so avoid upsert({ where: { userId } }) here.
  const existing = await tx.profile.findFirst({
    where: { userId },
    select: { id: true, role: true },
  });

  if (existing) {
    if (decideInviteAcceptExistingProfileRole(existing.role, data.role) === 'refuse') {
      throw new InviteAcceptExistingProfileError();
    }
    return tx.profile.update({
      where: { id: existing.id },
      data: {
        ...(data.preserveExistingRole ? {} : { role: data.role }),
        profilePhone: data.profilePhone ?? undefined,
      },
    });
  }

  return tx.profile.create({
    data: {
      userId,
      role: data.role,
      profilePhone: data.profilePhone ?? undefined,
      consentTerms: data.consentTerms ?? false,
      consentCommunications: data.consentCommunications ?? false,
    },
  });
}

class InviteAcceptAlreadyAffiliatedError extends Error {
  readonly code = 'ALREADY_AFFILIATED' as const;
}

class InviteAcceptPartnerLinkMissingError extends Error {
  readonly code = 'PARTNER_LINK_REQUIRED' as const;
}

function refusePartnerInviteWithoutLink() {
  return NextResponse.json(
    {
      error:
        'This partner invitation is missing a partner organisation. Ask an admin to send a new invite from the partner page.',
      code: 'PARTNER_LINK_REQUIRED',
    },
    { status: 400 },
  );
}

async function requirePartnerInviteTarget(
  tx: InviteTx,
  invitation: Pick<AcceptInvitation, 'role' | 'subgroupId'>,
): Promise<string | null> {
  if (invitation.role !== 'partner') return null;
  const subgroup = invitation.subgroupId
    ? await tx.subgroup.findUnique({
        where: { id: invitation.subgroupId },
        select: { partnerId: true },
      })
    : null;
  const decision = decideInviteAcceptPartnerProvisioning({
    invitationRole: invitation.role,
    subgroupPartnerId: subgroup?.partnerId,
  });
  switch (decision) {
    case 'skip':
      return null;
    case 'link':
      return subgroup?.partnerId ?? null;
    case 'refuse':
      throw new InviteAcceptPartnerLinkMissingError();
    default: {
      const _exhaustive: never = decision;
      throw new Error(`Unhandled partner invite provisioning: ${_exhaustive}`);
    }
  }
}

async function ensurePartnerUserLink(tx: InviteTx, userId: string, partnerId: string) {
  const existing = await tx.partnerUser.findFirst({
    where: { userId },
    select: { id: true, partnerId: true },
  });

  const decision = decideInviteAcceptExistingPartnerLink({
    invitationRole: 'partner',
    targetPartnerId: partnerId,
    existingPartnerId: existing?.partnerId ?? null,
  });
  switch (decision) {
    case 'keep':
      return;
    case 'refuse':
      throw new InviteAcceptAlreadyAffiliatedError();
    case 'assign':
      await tx.partnerUser.create({
        data: { partnerId, userId },
      });
      return;
    default: {
      const _exhaustive: never = decision;
      throw new Error(`Unhandled invite partner decision: ${_exhaustive}`);
    }
  }
}

async function ensureMemberSubgroupLink(
  tx: InviteTx,
  memberId: string,
  subgroupId: string,
  assignedBy: string
) {
  const existing = await tx.memberSubgroup.findFirst({
    where: { memberId, subgroupId },
    select: { id: true },
  });

  if (existing) return;

  await tx.memberSubgroup.create({
    data: {
      memberId,
      subgroupId,
      assignedBy,
      assignmentType: 'manual_admin',
    },
  });
}

async function findRoleByName(tx: InviteTx, name: string) {
  return tx.role.findFirst({ where: { name } });
}

async function loadInviterForNotification(invitedById: string) {
  try {
    return await prisma.$transaction((tx) => tx.user.findFirst({
      where: { id: invitedById },
      select: { fullName: true, email: true },
    }));
  } catch (err) {
    inviteAcceptLog('notify:inviter_lookup_failed', { err });
    return null;
  }
}

/** Debug breadcrumbs for preview/Vercel logs (no PII). */
function inviteAcceptLog(
  step: string,
  data: { invitationId?: string; err?: unknown }
) {
  const err = data.err;
  const extra =
    err && typeof err === 'object' && 'code' in err
      ? { prismaCode: (err as { code?: string }).code }
      : {};
  console.error('[invite-accept]', step, {
    invitationId: data.invitationId,
    ...extra,
  });
}

async function ensureAppUserForInvite(
  tx: InviteTx,
  authUserId: string,
  data: {
    organizationId: string;
    email: string;
    fullName: string;
    phone: string | null;
    enrolledProgram: string | null;
    enrolledAt: Date | null;
  }
): Promise<string> {
  // Live DB may lack users.email unique index; avoid upsert which assumes schema constraints.
  const byId = await tx.user.findFirst({
    where: { id: authUserId },
    select: { id: true, organizationId: true },
  });
  if (byId) {
    // Existing invitees keep their tenant. Never stamp organizationId here.
    await tx.user.update({
      where: { id: authUserId },
      data: buildInviteAcceptExistingUserUpdate({
        fullName: data.fullName,
        email: data.email,
        phone: data.phone,
        enrolledProgram: data.enrolledProgram,
        enrolledAt: data.enrolledAt,
      }),
      select: { id: true },
    });
    return byId.organizationId;
  }

  const byEmail = await findExistingUserByInviteEmail(tx, data.email);
  if (byEmail) {
    throw new Error(
      'INVITE_ACCEPT_EMAIL_USER_ID_MISMATCH: public.users has this email on a different id than Supabase auth'
    );
  }

  await tx.user.create({
    data: {
      id: authUserId,
      organizationId: data.organizationId,
      email: data.email,
      fullName: data.fullName,
      phone: data.phone,
      enrolledProgram: data.enrolledProgram,
      enrolledAt: data.enrolledAt,
    },
    select: { id: true },
  });
  return data.organizationId;
}

/**
 * INVARIANT: CourseEnrollment must stay in sync with User.enrolledProgram.
 * Called inside invite-accept transactions when the invitation assigns a program.
 */
async function ensureCourseEnrollmentForInvite(
  tx: InviteTx,
  userId: string,
  organizationId: string,
  programSlug: string,
  adminId?: string | null,
  preserveLegacyAssignment = false,
) {
  const canonicalProgramSlug = canonicalizeProgramSlug(programSlug);
  // Multi-program: invite-accept creates the invited user's first row,
  // mark it primary. Composite-keyed upsert prevents duplicate
  // (userId, programSlug) rows on retry.
  await upsertEquivalentCourseEnrollment(tx, {
    userId,
    programSlug: canonicalProgramSlug,
    preserveLegacyAssignment,
    create: {
      organizationId,
      curriculumVersion: activeCurriculumVersion(canonicalProgramSlug),
      isPrimary: true,
      enrolledAt: new Date(),
      enrolledByAdminId: adminId ?? null,
    },
    update: {
      isPrimary: true,
      enrolledAt: new Date(),
      enrolledByAdminId: adminId ?? null,
    },
  });
}

type CounselorAffiliationValue = 'wap_staff' | 'partner' | 'independent' | 'community_ambassador';

function resolveCounselorAffiliation(
  requested: string | null,
  partnerId: string | null,
): CounselorAffiliationValue {
  if (
    requested === 'wap_staff' ||
    requested === 'partner' ||
    requested === 'independent' ||
    requested === 'community_ambassador'
  ) {
    return requested;
  }
  // Legacy invites (no affiliation stored): derive from partner linkage. The DB
  // column defaults to 'wap_staff', which silently misclassifies
  // partner-invited counselors when nothing sets it explicitly.
  return partnerId ? 'partner' : 'wap_staff';
}

async function ensureCounselorRow(
  tx: InviteTx,
  userId: string,
  partnerId: string | null,
  requestedAffiliation: string | null = null,
) {
  const affiliation = resolveCounselorAffiliation(requestedAffiliation, partnerId);

  const existing = await tx.counselor.findFirst({
    where: { userId },
    select: { id: true, partnerId: true, active: true, affiliation: true },
  });

  const decision = decideInviteAcceptExistingCounselorLink({
    invitationRole: 'counselor',
    targetPartnerId: partnerId,
    existingCounselor: Boolean(existing),
    existingPartnerId: existing?.partnerId ?? null,
  });
  switch (decision) {
    case 'refuse':
      throw new InviteAcceptAlreadyAffiliatedError();
    case 'keep':
      if (
        existing
        && (!existing.active || existing.affiliation !== affiliation)
      ) {
        await tx.counselor.update({
          where: { id: existing.id },
          data: { affiliation, active: true },
        });
      }
      return;
    case 'assign':
      break;
    default: {
      const _exhaustive: never = decision;
      throw new Error(`Unhandled invite counselor decision: ${_exhaustive}`);
    }
  }

  await tx.counselor.create({
    data: {
      userId,
      partnerId,
      affiliation,
      active: true,
    },
  });
}export const POST = withApiGuc(async (request: NextRequest) => {
  try {
    const ip = getClientIpFromRequest(request);
    const { success: withinLimit } = await checkInviteAcceptRateLimit(ip);
    if (!withinLimit) {
      return NextResponse.json({ error: 'Too many attempts. Please try again in an hour.' }, { status: 429 });
    }
  
    const o = await readJsonObjectBody(request);
    if (!o) {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }
  
    const token = typeof o.token === 'string' ? o.token.trim() : '';
    const fullName = typeof o.fullName === 'string' ? o.fullName.trim() : '';
    const phone = typeof o.phone === 'string' ? o.phone.trim() || null : null;
    const password = typeof o.password === 'string' ? o.password : '';
  
    if (!token || token.length < 32) {
      return NextResponse.json({ error: 'Invalid or missing token' }, { status: 400 });
    }
  
    try {
      const invitation = await prisma.$transaction((tx) => tx.invitation.findFirst({
        where: { token },
        select: {
          id: true,
          email: true,
          role: true,
          invitedById: true,
          subgroupId: true,
          partnerId: true,
          counselorAffiliation: true,
          programSlug: true,
          status: true,
          expiresAt: true,
        },
      }));
  
      if (!invitation) {
        return NextResponse.json({ error: 'Invitation not found' }, { status: 404 });
      }
  
      if (invitation.status !== 'pending') {
        return NextResponse.json(
          { error: invitation.status === 'accepted' ? 'Already accepted' : 'Invitation no longer valid' },
          { status: 400 }
        );
      }
  
      if (new Date() > invitation.expiresAt) {
        await prisma.$transaction((tx) => tx.invitation.update({
          where: { id: invitation.id },
          data: { status: 'expired' },
        }));
        return NextResponse.json({ error: 'Invitation has expired' }, { status: 400 });
      }
      if (invitation.role === 'partner') {
        const subgroupId = invitation.subgroupId;
        const subgroup = subgroupId
          ? await prisma.$transaction((tx) => tx.subgroup.findUnique({
              where: { id: subgroupId },
              select: { partnerId: true },
            }))
          : null;
        if (
          decideInviteAcceptPartnerProvisioning({
            invitationRole: invitation.role,
            subgroupPartnerId: subgroup?.partnerId,
          }) === 'refuse'
        ) {
          return refusePartnerInviteWithoutLink();
        }
      }
      if (
        invitation.role === 'member'
        && isCurriculumMigrationPending(invitation.programSlug)
      ) {
        return NextResponse.json(
          {
            error: CURRICULUM_MIGRATION_PENDING_MESSAGE,
            code: CURRICULUM_MIGRATION_PENDING_CODE,
          },
          { status: 409 },
        );
      }
  
      // Match admin invite storage (lowercased) and avoid an unnecessary user_roles/roles join:
      // accept flow does not read userRoles; a broken roles join would 500 both branches here.
      const inviteEmail = String(invitation.email).trim().toLowerCase();
      const existingUser = await prisma.$transaction((tx) =>
        findExistingUserByInviteEmail(tx, inviteEmail),
      );
  
      if (existingUser) {
        if (!fullName) {
          return NextResponse.json({ error: 'Name is required' }, { status: 400 });
        }
        return await acceptExistingUser(existingUser, invitation, fullName, request);
      }
  
      if (!fullName) {
        return NextResponse.json({ error: 'Name is required' }, { status: 400 });
      }

      // An Auth-only invitee can return with their own signed-in session after
      // an earlier app transaction failed. They do not need to provide a new
      // password, and their existing Auth credentials must not be changed.
      const signedInUser = await getUser();
      if (signedInUser?.email?.trim().toLowerCase() === inviteEmail) {
        return await finishNewUserDbSetup(signedInUser.id, invitation, fullName, phone, request);
      }

      if (!password || password.length < 8) {
        return NextResponse.json(
          { error: 'Name and password (min 8 chars) are required for new accounts' },
          { status: 400 }
        );
      }
  
      inviteAcceptLog('route:before_createNewUser', { invitationId: invitation.id });
      return await createNewUserAndAccept(invitation, fullName, phone, password, request);
    } catch (e) {
      inviteAcceptLog('route:outer_catch', { err: e });
      console.error('[api/invite/accept]', e);
      return NextResponse.json(
        { error: 'Something went wrong accepting this invitation. Please try again.' },
        { status: 500 }
      );
    }
  } catch (error) {
    console.error('/invite/accept:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});

async function acceptExistingUser(
  user: {
    id: string;
    fullName: string;
    email: string;
    enrolledProgram: string | null;
    courseEnrollments: Array<{ programSlug: string }>;
  },
  invitation: AcceptInvitation,
  fullName: string,
  _request: NextRequest
) {
  const invitationId = invitation.id;
  // A matching public.users email is not proof that this invitation belongs to
  // the same Supabase identity. The invitation is a bearer token; never grant
  // its role to a stale or mismatched app row before checking Auth by ID.
  try {
    const { data, error } = await getSupabaseAdmin().auth.admin.getUserById(user.id);
    if (error && error.status !== 404 && error.code !== 'user_not_found') throw error;
    const inviteEmail = invitation.email.trim().toLowerCase();
    if (
      Boolean(error)
      || !data?.user
      || data.user.id !== user.id
      || data.user.email?.trim().toLowerCase() !== inviteEmail
      || user.email.trim().toLowerCase() !== inviteEmail
    ) {
      return NextResponse.json(
        { error: 'This invitation needs account review before it can be accepted.', code: 'INVITE_IDENTITY_REVIEW_REQUIRED' },
        { status: 409 },
      );
    }
  } catch (error) {
    inviteAcceptLog('auth:existing_user_lookup_failed', { invitationId, err: error });
    return NextResponse.json(
      { error: 'Account verification is temporarily unavailable. Please try again.' },
      { status: 503 },
    );
  }

  let _txStep = 'start';
  try {
    await prisma.$transaction(async (tx) => {
      _txStep = 'assert_existing_profile_role';
      const profileDecision = await assertInviteAcceptProfileRole(tx, user.id, invitation.role);

      _txStep = 'resolve_existing_program';
      const programAssignment = await loadInviteAcceptProgramAssignment(tx, user.id);
      const programDecision = decideInviteAcceptExistingProgram({
        invitationRole: invitation.role,
        invitationProgramSlug: invitation.programSlug,
        enrolledProgram: programAssignment.enrolledProgram,
        primaryProgramSlug: programAssignment.primaryProgramSlug,
      });
      if (programDecision === 'refuse') {
        throw new InviteAcceptAlreadyEnrolledError();
      }

      _txStep = 'assert_existing_tenant';
      await assertInviteAcceptExistingTenant(
        tx,
        programAssignment.organizationId,
        invitation.invitedById,
      );

      _txStep = 'resolve_existing_affiliation';
      const partnerTargetId = await requirePartnerInviteTarget(tx, invitation);
      if (partnerTargetId) {
        const existingLink = await tx.partnerUser.findFirst({
          where: { userId: user.id },
          select: { partnerId: true },
        });
        if (
          decideInviteAcceptExistingPartnerLink({
            invitationRole: 'partner',
            targetPartnerId: partnerTargetId,
            existingPartnerId: existingLink?.partnerId ?? null,
          }) === 'refuse'
        ) {
          throw new InviteAcceptAlreadyAffiliatedError();
        }
      }
      if (invitation.role === 'counselor') {
        const existingCounselor = await tx.counselor.findFirst({
          where: { userId: user.id },
          select: { partnerId: true },
        });
        if (
          decideInviteAcceptExistingCounselorLink({
            invitationRole: 'counselor',
            targetPartnerId: invitation.partnerId ?? null,
            existingCounselor: Boolean(existingCounselor),
            existingPartnerId: existingCounselor?.partnerId ?? null,
          }) === 'refuse'
        ) {
          throw new InviteAcceptAlreadyAffiliatedError();
        }
      }

      _txStep = 'claim_invitation_existing';
      await claimPendingInvitationForAccept(tx, invitation.id, user.id);

      _txStep = 'update_existing_user';
      await tx.user.update({
        where: { id: user.id },
        data: buildInviteAcceptExistingUserUpdate({
          fullName: fullName || user.fullName,
        }),
        select: { id: true },
      });

      // Ensure the user has a profile row (may be missing for older/imported accounts)
      _txStep = 'ensure_existing_profile';
      await ensureProfileRow(tx, user.id, {
        role: profileRoleForInvitation(invitation.role),
        preserveExistingRole: profileDecision === 'keep',
        consentTerms: false,
        consentCommunications: false,
      });

      if (invitation.role === 'admin') {
        _txStep = 'find_admin_role_existing';
        const adminRole = await findRoleByName(tx, 'admin');
        if (adminRole) {
          _txStep = 'ensure_admin_role_existing';
          await tx.userRole.upsert({
            where: { userId_roleId: { userId: user.id, roleId: adminRole.id } },
            create: { userId: user.id, roleId: adminRole.id },
            update: {},
          });
        }
      }

      if (invitation.role === 'partner' && invitation.subgroupId && partnerTargetId) {
        _txStep = 'ensure_partner_user_existing';
        await ensurePartnerUserLink(tx, user.id, partnerTargetId);
        _txStep = 'ensure_member_subgroup_existing';
        await ensureMemberSubgroupLink(tx, user.id, invitation.subgroupId, invitation.invitedById);
      }

      switch (programDecision) {
        case 'keep':
          break;
        case 'assign': {
          if (!invitation.programSlug) {
            throw new Error('invite-accept assign requires a program slug');
          }
          _txStep = 'update_member_program_existing';
          await tx.user.update({
            where: { id: user.id },
            data: {
              enrolledProgram: canonicalizeProgramSlug(invitation.programSlug),
              enrolledAt: new Date(),
              programChangedAt: new Date(),
            },
            select: { id: true },
          });
          _txStep = 'sync_course_enrollment_existing';
          const existingUserOrg = await tx.user.findUnique({
            where: { id: user.id },
            select: { organizationId: true },
          });
          if (existingUserOrg) {
            await ensureCourseEnrollmentForInvite(
              tx,
              user.id,
              existingUserOrg.organizationId,
              invitation.programSlug,
              invitation.invitedById,
            );
          }
          break;
        }
        default: {
          const _exhaustive: never = programDecision;
          throw new Error(`Unhandled invite program decision: ${_exhaustive}`);
        }
      }

      if (invitation.role === 'counselor') {
        _txStep = 'find_counselor_role_existing';
        const counselorRoleRow = await findRoleByName(tx, 'counselor');
        if (counselorRoleRow) {
          _txStep = 'ensure_counselor_role_existing';
          await tx.userRole.upsert({
            where: { userId_roleId: { userId: user.id, roleId: counselorRoleRow.id } },
            create: { userId: user.id, roleId: counselorRoleRow.id },
            update: {},
          });
        }
        _txStep = 'ensure_counselor_row_existing';
        await ensureCounselorRow(tx, user.id, invitation.partnerId ?? null, invitation.counselorAffiliation);
      }

    });
  } catch (dbError) {
    if (dbError instanceof InvitationClaimError) {
      return NextResponse.json({ error: 'Invitation no longer valid' }, { status: 400 });
    }
    if (dbError instanceof InviteAcceptAlreadyAffiliatedError) {
      return NextResponse.json(
        { error: 'Already linked to another partner. Changes require admin.', code: 'ALREADY_AFFILIATED' },
        { status: 409 },
      );
    }
    if (dbError instanceof InviteAcceptPartnerLinkMissingError) {
      return refusePartnerInviteWithoutLink();
    }
    if (dbError instanceof InviteAcceptExistingProfileError) {
      return refuseExistingProfileRole();
    }
    if (dbError instanceof InviteAcceptWrongOrganizationError) {
      return refuseWrongOrganization();
    }
    if (dbError instanceof InviteAcceptAlreadyEnrolledError) {
      return NextResponse.json(
        { error: 'Already enrolled in a program. Changes require admin.', code: 'ALREADY_ENROLLED' },
        { status: 400 },
      );
    }
    console.error('[acceptExistingUser] transaction failed:', dbError);
    return NextResponse.json(
      { error: 'Failed to update your account with the new role. Please try again.' },
      { status: 500 }
    );
  }

  const roleLabel = invitationRoleLabel(invitation.role);
  if (invitation.role === 'member') {
    after(async () => {
      try {
        const existingMember = await crossTenantOK(() =>
          prisma.user.findUnique({
            where: { id: user.id },
            select: { organizationId: true },
          }),
        );
        if (existingMember?.organizationId) {
          await ensureSelfServeCounselorAssigned({
            memberId: user.id,
            organizationId: existingMember.organizationId,
          });
        }
      } catch (err) {
        console.error('[invite/accept] auto-assign existing member failed:', err);
      }
    });
  }
  const inviter = await loadInviterForNotification(invitation.invitedById);

  if (inviter?.email) {
    after(() =>
      sendInvitationAcceptedEmail({
        to: inviter.email,
        accepterName: fullName || user.fullName,
        accepterEmail: user.email,
        role: roleLabel,
      }).catch((err) => console.error('Invitation accepted email failed:', err))
    );
  }

  return NextResponse.json({
    ok: true,
    message: 'Invitation accepted. You can now log in.',
    redirectTo: inviteAcceptLoginRedirect(invitation.role),
  });
}

async function createNewUserAndAccept(
  invitation: AcceptInvitation,
  fullName: string,
  phone: string | null,
  password: string,
  request: NextRequest
) {
  const inviteEmail = String(invitation.email).trim().toLowerCase();

  let supabase: ReturnType<typeof getSupabaseAdmin>;
  try {
    supabase = getSupabaseAdmin();
  } catch (err) {
    console.error('[createNewUserAndAccept] Supabase admin client unavailable:', err);
    return NextResponse.json(
      {
        error:
          'Account signup is temporarily unavailable. If this continues, contact support.',
      },
      { status: 503 }
    );
  }

  let authCreateResult: AuthCreateResult;
  try {
    authCreateResult = await supabase.auth.admin.createUser({
      email: inviteEmail,
      password,
      email_confirm: true,
      user_metadata: { full_name: fullName, phone },
    });
  } catch (err) {
    inviteAcceptLog('supabase:create_user_threw', { invitationId: invitation.id, err });
    console.error('[createNewUserAndAccept] createUser threw:', err);
    return NextResponse.json(
      {
        error: 'Something went wrong accepting this invitation. Please try again.',
        debugStep: 'create_auth_user',
      },
      { status: 500 }
    );
  }

  const { data: authData, error: authError } = authCreateResult;

  if (authError) {
    if (authError.message.includes('already') || authError.code === 'user_already_exists') {
      // Check if a DB record exists for this email
      const existing = await prisma.$transaction((tx) =>
        findExistingUserByInviteEmail(tx, inviteEmail),
      );
      if (existing) {
        return acceptExistingUser(existing, invitation, fullName, request);
      }
      return NextResponse.json(
        {
          error: 'An account with this email already exists. Sign in or reset your password, then try this invitation again.',
          code: 'INVITE_ACCOUNT_RECOVERY_REQUIRED',
        },
        { status: 409 },
      );
    }
    return NextResponse.json(
      { error: authError.message },
      { status: 400 }
    );
  }

  const authUser = authData.user;
  if (!authUser) {
    return NextResponse.json({ error: 'Account creation failed' }, { status: 500 });
  }

  inviteAcceptLog('supabase:user_created', { invitationId: invitation.id });
  return finishNewUserDbSetup(authUser.id, invitation, fullName, phone, request, authCreateResult);
}

async function finishNewUserDbSetup(
  authUserId: string,
  invitation: AcceptInvitation,
  fullName: string,
  phone: string | null,
  request: NextRequest,
  createdAuthResult?: AuthCreateResult,
) {
  // Inviter org first, then request host / x-wap-org-id, default last.
  // Multi-tenant invites were broken when every accept landed in the
  // default org (AUDIT §C-T2). Existing user rows never get restamped.
  let organizationId: string;
  try {
    const inviter = await prisma.$transaction((tx) => tx.user.findUnique({
      where: { id: invitation.invitedById },
      select: { organizationId: true },
    }));
    const requestOrganizationId = inviter?.organizationId
      ? null
      : await tryResolveOrgFromRequest(request.headers);
    const chosen = chooseInviteAcceptOrganizationId(
      inviter?.organizationId,
      requestOrganizationId,
      '',
    );
    organizationId = chosen || await getDefaultOrganizationId();
  } catch (err) {
    console.error('[finishNewUserDbSetup] organization resolution failed:', err);
    return NextResponse.json(
      {
        error:
          'Server configuration error: could not resolve inviting organization. Please contact support.',
      },
      { status: 500 }
    );
  }

  // A signed-in existing Auth identity passes no createdAuthResult, so its app
  // metadata is never restamped from this invitation.
  if (createdAuthResult) {
    await stampCreatedAuthUserProvisionIntent(getSupabaseAdmin(), createdAuthResult, {
      role: invitation.role,
      organizationId,
      source: 'invitation_accept',
    });
  }

  const invitationId = invitation.id;
  let _txStep = 'start';
  let assignedOrganizationId = organizationId;
  try {
    await prisma.$transaction(async (tx) => {
      inviteAcceptLog('tx:start', { invitationId });

      _txStep = 'assert_existing_profile_role';
      const profileDecision = await assertInviteAcceptProfileRole(tx, authUserId, invitation.role);

      _txStep = 'resolve_existing_program';
      const programAssignment = await loadInviteAcceptProgramAssignment(tx, authUserId);
      const programDecision = decideInviteAcceptExistingProgram({
        invitationRole: invitation.role,
        invitationProgramSlug: invitation.programSlug,
        enrolledProgram: programAssignment.enrolledProgram,
        primaryProgramSlug: programAssignment.primaryProgramSlug,
      });
      if (programDecision === 'refuse') {
        throw new InviteAcceptAlreadyEnrolledError();
      }
      const assignProgram = programDecision === 'assign' && Boolean(invitation.programSlug);

      _txStep = 'assert_existing_tenant';
      await assertInviteAcceptExistingTenant(
        tx,
        programAssignment.organizationId,
        invitation.invitedById,
      );

      _txStep = 'assert_partner_provisioning';
      const partnerTargetId = await requirePartnerInviteTarget(tx, invitation);

      _txStep = 'claim_invitation';
      await claimPendingInvitationForAccept(tx, invitation.id, authUserId);

      _txStep = 'find_member_role';
      let memberRole = await findRoleByName(tx, 'member');
      if (!memberRole) {
        _txStep = 'create_member_role';
        inviteAcceptLog('tx:role_member_create', { invitationId });
        memberRole = await tx.role.create({ data: { name: 'member' } });
      }

      const inviteEmailNorm = String(invitation.email).trim().toLowerCase();
      _txStep = 'ensure_app_user';
      inviteAcceptLog('tx:ensure_app_user', { invitationId });
      const stampedOrganizationId = await ensureAppUserForInvite(tx, authUserId, {
        organizationId,
        email: inviteEmailNorm,
        fullName,
        phone,
        enrolledProgram: assignProgram && invitation.programSlug
          ? canonicalizeProgramSlug(invitation.programSlug)
          : null,
        enrolledAt: assignProgram ? new Date() : null,
      });
      assignedOrganizationId = stampedOrganizationId;

      if (assignProgram && invitation.programSlug) {
        _txStep = 'sync_course_enrollment_new';
        await ensureCourseEnrollmentForInvite(
          tx, authUserId, stampedOrganizationId, invitation.programSlug, invitation.invitedById
        );
      }

      if (invitation.role !== 'counselor') {
        _txStep = 'ensure_member_role';
        inviteAcceptLog('tx:user_role_member_upsert', { invitationId });
        await tx.userRole.upsert({
          where: { userId_roleId: { userId: authUserId, roleId: memberRole.id } },
          create: { userId: authUserId, roleId: memberRole.id },
          update: {},
        });
      }

      _txStep = 'ensure_profile';
      inviteAcceptLog('tx:ensure_profile', { invitationId });
      await ensureProfileRow(tx, authUserId, {
        role: profileRoleForInvitation(invitation.role),
        preserveExistingRole: profileDecision === 'keep',
        profilePhone: phone,
      });

      if (invitation.role === 'admin') {
        _txStep = 'find_admin_role';
        const adminRole = await findRoleByName(tx, 'admin');
        if (adminRole) {
          _txStep = 'ensure_admin_role';
          inviteAcceptLog('tx:user_role_admin_upsert', { invitationId });
          await tx.userRole.upsert({
            where: { userId_roleId: { userId: authUserId, roleId: adminRole.id } },
            create: { userId: authUserId, roleId: adminRole.id },
            update: {},
          });
        }
      }

      if (invitation.role === 'partner' && invitation.subgroupId && partnerTargetId) {
        _txStep = 'ensure_partner_user';
        inviteAcceptLog('tx:partner_subgroup', { invitationId });
        await ensurePartnerUserLink(tx, authUserId, partnerTargetId);
        _txStep = 'ensure_member_subgroup';
        await ensureMemberSubgroupLink(tx, authUserId, invitation.subgroupId, invitation.invitedById);
      }

      if (invitation.role === 'counselor') {
        _txStep = 'find_counselor_role';
        const counselorRoleRow = await findRoleByName(tx, 'counselor');
        if (counselorRoleRow) {
          _txStep = 'ensure_counselor_role';
          inviteAcceptLog('tx:user_role_counselor_upsert', { invitationId });
          await tx.userRole.upsert({
            where: { userId_roleId: { userId: authUserId, roleId: counselorRoleRow.id } },
            create: { userId: authUserId, roleId: counselorRoleRow.id },
            update: {},
          });
        }
        _txStep = 'ensure_counselor_row';
        inviteAcceptLog('tx:ensure_counselor', { invitationId });
        await ensureCounselorRow(tx, authUserId, invitation.partnerId ?? null, invitation.counselorAffiliation);
      }

    });
  } catch (dbError) {
    if (dbError instanceof InvitationClaimError) {
      return NextResponse.json({ error: 'Invitation no longer valid' }, { status: 400 });
    }
    if (dbError instanceof InviteAcceptAlreadyAffiliatedError) {
      return NextResponse.json(
        { error: 'Already linked to another partner. Changes require admin.', code: 'ALREADY_AFFILIATED' },
        { status: 409 },
      );
    }
    if (dbError instanceof InviteAcceptPartnerLinkMissingError) {
      return refusePartnerInviteWithoutLink();
    }
    if (dbError instanceof InviteAcceptExistingProfileError) {
      return refuseExistingProfileRole();
    }
    if (dbError instanceof InviteAcceptWrongOrganizationError) {
      return refuseWrongOrganization();
    }
    if (dbError instanceof InviteAcceptAlreadyEnrolledError) {
      return NextResponse.json(
        { error: 'Already enrolled in a program. Changes require admin.', code: 'ALREADY_ENROLLED' },
        { status: 400 },
      );
    }
    inviteAcceptLog('tx:failed', { invitationId, err: dbError });
    console.error('[finishNewUserDbSetup] transaction failed:', dbError);
    return NextResponse.json(
      { error: 'Failed to complete signup. Please try again.' },
      { status: 500 }
    );
  }

  const roleLabel = invitationRoleLabel(invitation.role);
  if (invitation.role === 'member') {
    after(() =>
      ensureSelfServeCounselorAssigned({
        memberId: authUserId,
        organizationId: assignedOrganizationId,
      }).catch((err) => console.error('[invite/accept] auto-assign new member failed:', err)),
    );
  }
  const inviter = await loadInviterForNotification(invitation.invitedById);

  if (inviter?.email) {
    after(() =>
      sendInvitationAcceptedEmail({
        to: inviter.email,
        accepterName: fullName,
        accepterEmail: invitation.email,
        role: roleLabel,
      }).catch((err) => console.error('Invitation accepted email failed:', err))
    );
  }

  return NextResponse.json({
    ok: true,
    message: 'Account created. You can now log in.',
    redirectTo: inviteAcceptLoginRedirect(invitation.role),
  });
}
