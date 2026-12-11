import { NextResponse } from 'next/server';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { User } from '@supabase/supabase-js';
import { getUser } from '@/lib/auth/server';
import { isAdmin, isCounselor, isSuperAdmin } from '@/lib/auth/roles';
import { prisma } from '@/lib/db/prisma';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { getActorOrganizationId } from '@/lib/tenant/organization';
import { withTenantScope, crossTenantOK } from '@/lib/tenant/withTenantScope';
import { trackEvent } from '@/lib/events/track';
import { findSupabaseAuthUserByEmail } from '@/lib/auth/supabaseAdminUsers';
import { stampCreatedAuthUserProvisionIntent } from '@/lib/auth/provisionIntent';
import { EXACT_EMAIL_CANDIDATE_LIMIT, normalizeEmail } from '@/lib/db/exactEmailMatch';
import { auditLog } from '@/lib/audit';
import { logAuditEvent } from '@/lib/audit/log';

import { withApiGuc } from '@/lib/db/withRequestGuc';

/**
 * Track A — Tenant Isolation Hardening (Sprint A.2 batch 5).
 * See `docs/PROGRAM-ENTERPRISE-GRADE.md` and `docs/TENANT-ISOLATION.md`.
 *
 * The new walk-in member is created inside the actor counselor's tenant,
 * not the default org. Three Prisma touches:
 *
 *   1. Pre-flight email lookup — `User.email` is `@unique` GLOBALLY in
 *      the current schema, so the duplicate check has to span all
 *      tenants. Wrapped in `crossTenantOK` to mark the intentional
 *      cross-tenant read for the audit script. Once the schema migrates
 *      to per-tenant uniqueness in Sprint A.3, this moves into
 *      `withTenantScope`.
 *   2. Free the soft-deleted email — must use `crossTenantOK` since
 *      the row found in (1) might have been seeded into another org
 *      historically; we still want to free the email slot.
 *   3. Create the new `User` row + `Profile` + (optional)
 *      `CounselorAssignment` in one transaction. `User.create` goes through
 *      `withTenantScope` on that transaction so the member is stamped with
 *      the actor's `organizationId`, and a profile/assignment failure rolls
 *      the User row back instead of leaving a profile-less member that a
 *      concurrent walk-in could 409 onto.
 *
 * Belt-and-braces: catch P2002 on the email field if the global
 * pre-check loses a race with a concurrent insert.
 */

/**
 * Walk-in session API — creates a brand-new member and starts an in-office
 * session. Counselor or admin (or super admin) only.
 *
 * Difference from /api/admin/members/create:
 *   - leaner intake: only firstName + email required (other intake fields
 *     are filled in during the session via the Profile step)
 *   - does NOT enroll in a program (that's a session step too)
 *   - assigns the calling counselor as the member's counselor (admins skip
 *     this — admins don't take member assignments)
 *   - returns the new memberId + a fresh sessionId for the run page
 */
const walkInSchema = z.object({
  firstName: z.string().min(1).max(100),
  lastName: z.string().max(100).optional().default(''),
  email: z.string().email().max(254),
  phone: z.string().max(40).optional().default(''),
  targetRole: z.string().max(200).optional().default(''),
});

const EXISTING_MEMBER_MESSAGE = 'A member with this email already exists.';

function uniqueConstraintTargets(error: Prisma.PrismaClientKnownRequestError): string[] {
  const target = error.meta?.target;
  if (Array.isArray(target)) return target.filter((value): value is string => typeof value === 'string');
  return typeof target === 'string' ? [target] : [];
}

function uniqueConstraintClaimsAuthId(targets: readonly string[]): boolean {
  return targets.includes('id') || targets.includes('users_pkey');
}

/**
 * `User.id` is the Supabase Auth id. Mixed-case email matching cannot see a
 * live member whose app email diverged from Auth (failed admin email change)
 * or whose row the concurrent walk-in already inserted.
 */
async function findAppUserClaimingAuthId(authId: string) {
  return crossTenantOK(() =>
    prisma.user.findUnique({
      where: { id: authId },
      select: { id: true, deletedAt: true },
    }),
  );
}

type AuthIdClaim =
  | { kind: 'active'; id: string }
  | { kind: 'soft_deleted'; id: string }
  | { kind: 'none' }
  | { kind: 'lookup_failed' };

async function authIdClaim(authId: string): Promise<AuthIdClaim> {
  try {
    const row = await findAppUserClaimingAuthId(authId);
    if (!row) return { kind: 'none' };
    if (row.deletedAt == null) return { kind: 'active', id: row.id };
    return { kind: 'soft_deleted', id: row.id };
  } catch (err) {
    console.error('[walk-in] auth-id claim lookup failed', err);
    return { kind: 'lookup_failed' };
  }
}

async function claimedActiveAppUser(authId: string): Promise<{ id: string } | 'lookup_failed' | null> {
  const claim = await authIdClaim(authId);
  switch (claim.kind) {
    case 'active':
      return { id: claim.id };
    case 'soft_deleted':
    case 'none':
      return null;
    case 'lookup_failed':
      return 'lookup_failed';
    default: {
      const _exhaustive: never = claim;
      return _exhaustive;
    }
  }
}

function existingMemberResponse(existingMemberId?: string) {
  return NextResponse.json(
    existingMemberId
      ? { error: EXISTING_MEMBER_MESSAGE, existingMemberId }
      : { error: EXISTING_MEMBER_MESSAGE },
    { status: 409 },
  );
}

export const POST = withApiGuc(async (request: Request) => {
  try {
    const user = await getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
  
    const [counselorRole, adminRole, superAdminRole] = await Promise.all([
      isCounselor(user.id),
      isAdmin(user.id),
      isSuperAdmin(user.id),
    ]);
    if (!counselorRole && !adminRole && !superAdminRole) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
  
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }
  
    const parsed = walkInSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.errors[0]?.message ?? 'Validation failed' },
        { status: 400 }
      );
    }
  
    const { firstName, lastName, email: emailRaw, phone, targetRole } = parsed.data;
    const email = normalizeEmail(emailRaw);
    const fullName = `${firstName} ${lastName}`.trim() || firstName;
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://www.workforceap.org';
  
    const supabase = getSupabaseAdmin();
  
    // Pre-flight self-heal: if a Prisma row with this email is soft-deleted,
    // its email is still occupying the @unique slot. Free it before we ask
    // Supabase to invite — otherwise even after Supabase succeeds we'd fail
    // when the transaction tries to insert the new User row. See #757 + #761.
    //
    // `User.email` is `@unique` GLOBALLY (not per-tenant) in the current
    // schema, so the lookup MUST span all tenants — `crossTenantOK` marks
    // the intentional bypass. The follow-up `update` below is also
    // unscoped because the soft-deleted row could legitimately live in
    // any tenant; we just want to free the email slot regardless.
    //
    // The unique index is case-sensitive. Apply signup already matches with
    // ILIKE + exact equality because mixed-case rows exist (legacy writes,
    // `ensureAppUserProvisioned`). A case-sensitive miss here would treat an
    // active member as an auth orphan and delete their login.
    // `mode: 'insensitive'` compiles to ILIKE, so `_`/`%` in the counselor's
    // address are wildcards — keep only genuine case-insensitive equality.
    const existingCandidates = await crossTenantOK(() =>
      prisma.user.findMany({
        where: { email: { equals: email, mode: 'insensitive' } },
        select: { id: true, email: true, deletedAt: true },
        take: EXACT_EMAIL_CANDIDATE_LIMIT,
      }),
    );
    const existingMatches = existingCandidates.filter(
      (candidate) => candidate.email != null && normalizeEmail(candidate.email) === email,
    );
    const existingActive = existingMatches.find((candidate) => candidate.deletedAt == null) ?? null;
    if (existingActive) {
      // Active Prisma row — existing member. Return their ID so the client can
      // offer a one-click "start session with them" path.
      return existingMemberResponse(existingActive.id);
    }
    for (const existingDeleted of existingMatches) {
      const freedEmail = `deleted_${existingDeleted.id}_${Date.now()}_${email}@deleted.invalid`.slice(0, 255);
      await crossTenantOK(() =>
        prisma.user.update({
          where: { id: existingDeleted.id },
          data: { email: freedEmail },
        }),
      );
    }
  
    // Invite first (sends a welcome / set-password email). Falls back to
    // createUser + reset-link if invite isn't available in this Supabase setup.
    //
    // Look up Auth before inviting: inviteUserByEmail can succeed while
    // returning an existing unconfirmed user (public signup that created Auth
    // then failed the User write). Rollback must not deleteUser that id.
    // provisionIntent.ts: only createUser proves this request minted Auth.
    let preexistingAuth: Awaited<ReturnType<typeof findSupabaseAuthUserByEmail>> = null;
    let preexistingAuthLookupFailed = false;
    try {
      preexistingAuth = await findSupabaseAuthUserByEmail(supabase, email);
    } catch (err) {
      preexistingAuthLookupFailed = true;
      console.error('[walk-in] preexisting auth lookup failed', err);
    }

    let { data: inviteData, error: inviteError } = await supabase.auth.admin.inviteUserByEmail(email, {
      redirectTo: `${siteUrl}/dashboard`,
      data: { full_name: fullName, phone, walked_in_by: user.id },
    });
  
    // Set when this request reuses an Auth user it did not create. A sibling
    // request may still be provisioning it, so failure cleanup must not
    // delete it. Also set when invite succeeds with an id that already
    // existed, or when the pre-invite lookup could not run (fail closed).
    let adoptedExistingAuth = false;

    // Second self-heal: leftover Auth after a prior failed provision.
    // Email ILIKE cannot see a live member whose app email diverged from Auth,
    // and a concurrent walk-in can commit the User row after this preflight —
    // never delete Auth when that id still has an active app user.
    //
    // If no User row claims the id yet, another request may be between
    // inviteUserByEmail and user.create. Deleting that Auth strands a
    // half-provisioned login. Adopt the existing Auth user instead.
    // Soft-deleted User rows still occupy the primary key (User.id is the
    // Auth id), so only that case deletes Auth and re-invites.
    if (inviteError?.message?.includes('already') || inviteError?.code === 'user_already_exists') {
      try {
        const orphan = preexistingAuthLookupFailed || !preexistingAuth
          ? await findSupabaseAuthUserByEmail(supabase, email)
          : preexistingAuth;
        if (orphan) {
          const claim = await authIdClaim(orphan.id);
          switch (claim.kind) {
            case 'lookup_failed':
              return NextResponse.json({ error: 'Failed to provision member account' }, { status: 500 });
            case 'active':
              return existingMemberResponse(claim.id);
            case 'soft_deleted': {
              await supabase.auth.admin.deleteUser(orphan.id);
              const retry = await supabase.auth.admin.inviteUserByEmail(email, {
                redirectTo: `${siteUrl}/dashboard`,
                data: { full_name: fullName, phone, walked_in_by: user.id },
              });
              inviteData = retry.data;
              inviteError = retry.error;
              break;
            }
            case 'none':
              inviteData = { user: orphan };
              inviteError = null;
              adoptedExistingAuth = true;
              break;
            default: {
              const _exhaustive: never = claim;
              return _exhaustive;
            }
          }
        }
      } catch (err) {
        console.error('[walk-in] orphan auth cleanup failed', err);
      }
    }
  
    let authUser: Pick<User, 'id' | 'email' | 'app_metadata'> | null = null;
    let createdAuthResult: Awaited<ReturnType<typeof supabase.auth.admin.createUser>> | null = null;
    if (!inviteError && inviteData.user) {
      authUser = inviteData.user;
      if (preexistingAuth?.id === authUser.id) {
        adoptedExistingAuth = true;
      }
    } else if (inviteError?.message?.includes('already') || inviteError?.code === 'user_already_exists') {
      return NextResponse.json(
        {
          error:
            'A member with this email already exists. Use the existing-member path from the In-office sessions index.',
        },
        { status: 409 }
      );
    } else {
      const tempPassword = `WfAP${Date.now().toString(36)}!`;
      const createResult = await supabase.auth.admin.createUser({
        email,
        password: tempPassword,
        email_confirm: true,
        user_metadata: { full_name: fullName, phone, walked_in_by: user.id },
      });
      const { data: createData, error: createError } = createResult;
      if (createError) {
        if (createError.message.includes('already')) {
          return existingMemberResponse();
        }
        console.error('[walk-in] supabase create error', createError);
        return NextResponse.json({ error: createError.message }, { status: 400 });
      }
      authUser = createData.user;
      createdAuthResult = createResult;
    }
  
    if (!authUser) {
      return NextResponse.json({ error: 'Account creation failed' }, { status: 500 });
    }
  
    // Walk-in lands in the actor's tenant, not the default org. Codex P1
    // catch on PR #1047 — using `getDefaultOrganizationId()` would mis-tag
    // a non-default-org counselor's walk-ins.
    const organizationId = await getActorOrganizationId(user.id);
    if (createdAuthResult) {
      await stampCreatedAuthUserProvisionIntent(supabase, createdAuthResult, {
        role: 'member', organizationId, source: 'counselor_walk_in',
      });
    }
  
    try {
      // User + profile + assignment commit together. Profile and
      // CounselorAssignment inherit tenancy via FK to User and stay on the
      // raw transaction client.
      await prisma.$transaction(async (tx) => {
        await withTenantScope(
          organizationId,
          (db) =>
            db.user.create({
              data: {
                id: authUser.id,
                organizationId,
                email,
                fullName,
                phone: phone || null,
              },
            }),
          tx,
        );

        await tx.profile.create({
          data: {
            userId: authUser.id,
          },
        });
  
        // Counselor (not admin) → assign self to the new member so the
        // resolveActOnBehalf check passes when the run page POSTs AI tools.
        if (counselorRole && !adminRole && !superAdminRole) {
          const counselor = await tx.counselor.findUnique({
            where: { userId: user.id },
            select: { id: true },
          });
          if (counselor) {
            await tx.counselorAssignment.create({
              data: {
                counselorId: counselor.id,
                memberId: authUser.id,
                active: true,
                notes: targetRole ? `Walk-in session, target role: ${targetRole}` : 'Walk-in session',
              },
            });
          }
        }
      });
    } catch (err) {
      console.error('[walk-in] db transaction failed', err);
      // Unique collisions: a concurrent walk-in may already own this Auth id
      // or email. Never delete Auth in those cases except an unused invite
      // colliding with a different member's email.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const targets = uniqueConstraintTargets(err);
        const claimed = await claimedActiveAppUser(authUser.id);
        if (claimed === 'lookup_failed') {
          return NextResponse.json({ error: 'Failed to provision member account' }, { status: 500 });
        }
        // Duplicate primary key: the other request already owns this Auth id.
        // Duplicate email on an unclaimed Auth id is this invite colliding with
        // a different member — drop only the unused Auth user.
        if (claimed || uniqueConstraintClaimsAuthId(targets)) {
          return existingMemberResponse(claimed?.id ?? authUser.id);
        }
        if (targets.includes('email') || targets.includes('users_email_key')) {
          if (!adoptedExistingAuth && !preexistingAuthLookupFailed) {
            try { await supabase.auth.admin.deleteUser(authUser.id); } catch { /* ignore */ }
          }
          return existingMemberResponse();
        }
      }
      // The transaction rolled back, so this request left no User row. Any
      // live row claiming the Auth id belongs to a concurrent request that
      // committed — never delete app rows here, and keep its Auth login.
      // Fail closed when the claim lookup cannot run, or when we could not
      // tell whether invite reused a preexisting Auth user.
      const claimed = await claimedActiveAppUser(authUser.id);
      if (claimed === 'lookup_failed' || claimed || adoptedExistingAuth || preexistingAuthLookupFailed) {
        return NextResponse.json({ error: 'Failed to provision member account' }, { status: 500 });
      }
      try {
        await supabase.auth.admin.deleteUser(authUser.id);
      } catch {
        /* swallow — manual cleanup will be needed */
      }
      return NextResponse.json({ error: 'Failed to provision member account' }, { status: 500 });
    }
  
    const sessionId = randomUUID();
  
    // Audit/analytics: who created whom, in what session.
    trackEvent({
      userId: authUser.id,
      eventName: 'apply_signup_completed',
      entityType: 'user',
      entityId: authUser.id,
      metadata: {
        via: 'walk-in-session',
        actorUserId: user.id,
        targetRole: targetRole || null,
      },
      sessionId,
    }).catch(() => {});

    auditLog({
      actorUserId: user.id,
      action: 'counselor_walk_in_member_created',
      targetType: 'User',
      targetId: authUser.id,
      metadata: { email: authUser.email, orgId: organizationId, targetRole: targetRole || null },
    }).catch(() => {});
    logAuditEvent({
      user: { id: user.id, role: 'counselor' },
      verb: 'created',
      object: { type: 'User', id: authUser.id },
      result: { success: true, extensions: { via: 'walk-in-session', targetRole: targetRole || null } },
      orgId: organizationId,
    }).catch(() => {});

    return NextResponse.json({
      memberId: authUser.id,
      sessionId,
      fullName,
      email: authUser.email,
    });
  } catch (error) {
    console.error('/counselor/sessions/walk-in:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});
