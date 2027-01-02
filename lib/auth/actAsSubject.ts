import { prisma } from '@/lib/db/prisma';
import { canSelfServeMemberAi } from '@/lib/auth/memberAiSelfServe';
import { isAdmin, isAdminInOrg, isSuperAdmin } from '@/lib/auth/roles';
import { createSupabaseServerClient } from '@/lib/auth/server';
import { isStaffMfaEnforcementEnabled } from '@/lib/auth/mfaConfig';
import { getAdminMfaTrustCookieName, verifyAdminMfaTrustToken } from '@/lib/auth/mfaTrust';
import { getClientIpFromRequest } from '@/lib/http/clientIp';
import { cookies, headers } from 'next/headers';

/**
 * Resolves the subject of an AI tool run when a counselor or admin runs the
 * tool on behalf of a member ("In-Office Session" workflow).
 *
 * Default — when subjectMemberId is unset — the actor IS the subject (member
 * running the tool for themselves). The legacy member self-serve path.
 *
 * On-behalf-of — when subjectMemberId is set — the actor must be one of:
 *   - super_admin
 *   - admin
 *   - counselor with an active CounselorAssignment to the subject member
 *
 * Returns the resolved subject userId + actor metadata that callers should
 * record on AI history rows so the member's dashboard can later render
 * "Your session with {actor.fullName} on {date}" cards.
 *
 * Per /plan-ceo-review reframe (2026-04-26): the platform's job is to
 * AMPLIFY the in-person counselor workflow ("dad brings them in, builds the
 * profile while they're in office") not REPLACE it. This is the auth
 * boundary that makes that real.
 */
export type ActOnBehalfResolution =
  | { ok: true; subjectUserId: string; isOnBehalf: false; actorUserId: string; actorName: string | null }
  | { ok: true; subjectUserId: string; isOnBehalf: true; actorUserId: string; actorName: string | null; actorRole?: 'super_admin' | 'admin' | 'counselor' }
  | { ok: false; status: 401 | 403 | 404 | 503; error: string; code?: string };

type StaffMfaFailure = Extract<ActOnBehalfResolution, { ok: false }>;

/**
 * Acting on behalf of a member is a staff action reached through member-facing
 * routes (/api/ai/*), which the middleware staff MFA gate does not cover.
 * Mirrors requireAgreementStaffMfa: AAL2, or AAL1 plus an enrolled factor and a
 * valid trusted-device cookie. A provider failure is a 503, never an allow.
 */
async function requireOnBehalfStaffMfa(actorUserId: string): Promise<StaffMfaFailure | null> {
  if (!isStaffMfaEnforcementEnabled()) return null;
  let assurance;
  try {
    const supabase = await createSupabaseServerClient({ preservePkce: true });
    const result = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    if (!result.error) assurance = result.data;
  } catch { /* A provider failure must not turn the MFA check into an allow. */ }
  if (!assurance || (assurance.currentLevel !== 'aal1' && assurance.currentLevel !== 'aal2')) {
    return { ok: false, status: 503, code: 'MFA_UNAVAILABLE', error: 'Unable to verify MFA. Please try again.' };
  }
  if (assurance.currentLevel === 'aal2') return null;
  const enrolled = assurance.nextLevel === 'aal2';
  if (enrolled) {
    const trusted = await (async () => {
      const [cookieStore, requestHeaders] = await Promise.all([cookies(), headers()]);
      // Headers adapter for the shared IP resolver only; nothing is fetched.
      const request = new Request('https://act-on-behalf-mfa.invalid', { headers: requestHeaders });
      return verifyAdminMfaTrustToken({
        token: cookieStore.get(getAdminMfaTrustCookieName())?.value,
        userId: actorUserId, userAgent: requestHeaders.get('user-agent'), ip: getClientIpFromRequest(request),
      });
    })().catch(() => false);
    if (trusted) return null;
  }
  return enrolled
    ? { ok: false, status: 403, code: 'MFA_REQUIRED', error: 'MFA required' }
    : { ok: false, status: 403, code: 'MFA_SETUP_REQUIRED', error: 'MFA setup required' };
}

export async function resolveActOnBehalf(
  actorUserId: string,
  subjectMemberId: string | null | undefined
): Promise<ActOnBehalfResolution> {
  // Default: actor runs tool on themselves (legacy member path)
  if (!subjectMemberId || subjectMemberId === actorUserId) {
    if (!(await canSelfServeMemberAi(actorUserId))) {
      return { ok: false, status: 403, error: 'Member access required' };
    }
    const actor = await prisma.user.findUnique({
      where: { id: actorUserId },
      select: { fullName: true },
    });
    return {
      ok: true,
      subjectUserId: actorUserId,
      isOnBehalf: false,
      actorUserId,
      actorName: actor?.fullName ?? null,
    };
  }

  // On-behalf-of: staff MFA first, so an AAL1 session learns nothing about the subject.
  const mfaFailure = await requireOnBehalfStaffMfa(actorUserId);
  if (mfaFailure) return mfaFailure;

  // On-behalf-of: validate authority
  const subject = await prisma.user.findUnique({
    where: { id: subjectMemberId, deletedAt: null },
    select: { id: true, organizationId: true },
  });
  if (!subject) {
    return { ok: false, status: 404, error: 'Member not found' };
  }

  const [superUser, adminUser, actor] = await Promise.all([
    isSuperAdmin(actorUserId),
    isAdmin(actorUserId),
    prisma.user.findUnique({ where: { id: actorUserId }, select: { fullName: true } }),
  ]);

  // super_admin is intentionally cross-tenant for platform ops.
  // org admins may only act on behalf of members in their own org.
  if (superUser) {
    return {
      ok: true,
      subjectUserId: subjectMemberId,
      isOnBehalf: true,
      actorUserId,
      actorName: actor?.fullName ?? null,
      actorRole: 'super_admin',
    };
  }
  if (adminUser && subject.organizationId && (await isAdminInOrg(actorUserId, subject.organizationId))) {
    return {
      ok: true,
      subjectUserId: subjectMemberId,
      isOnBehalf: true,
      actorUserId,
      actorName: actor?.fullName ?? null,
      actorRole: 'admin',
    };
  }

  // Counselor: must have an active assignment to this member
  const assignment = await prisma.counselorAssignment.findFirst({
    where: {
      memberId: subjectMemberId,
      active: true,
      counselor: { userId: actorUserId, active: true },
    },
    select: { id: true },
  });
  if (!assignment) {
    return {
      ok: false,
      status: 403,
      error: 'You are not authorized to run tools on behalf of this member.',
    };
  }

  return {
    ok: true,
    subjectUserId: subjectMemberId,
    isOnBehalf: true,
    actorUserId,
    actorName: actor?.fullName ?? null,
    actorRole: 'counselor',
  };
}
