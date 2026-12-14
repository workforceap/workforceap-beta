import { NextRequest, NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/server';
import { requireAdmin } from '@/lib/auth/roles';
import { prisma } from '@/lib/db/prisma';
import { withTenantScope } from '@/lib/tenant/withTenantScope';
import { getActorOrganizationId } from '@/lib/tenant/organization';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { findSupabaseAuthUserByEmail } from '@/lib/auth/supabaseAdminUsers';
import {
  authProviderFailureStatus,
  classifyAuthProviderError,
  describeAuthProviderFailure,
} from '@/lib/auth/authProviderError';
import { captureApiError } from '@/lib/observability/captureApiError';
import { z } from 'zod';

import { withApiGuc } from '@/lib/db/withRequestGuc';
import { auditLog } from '@/lib/audit';
import { logAuditEvent } from '@/lib/audit/log';
import { classifyFailedSignupProvision } from '@/lib/auth/signupAuthCleanup';

const bodySchema = z.object({
  email: z.string().email(),
});

class PartnerInviteConflictError extends Error {}

/**
 * User row and partner_users link commit together. Invite already created
 * Auth (and may have emailed a login). Splitting these writes left an Auth
 * identity whose next layout provision stamped a baseline member with no
 * partner_users row.
 */
async function provisionPartnerInvite(params: {
  userId: string;
  organizationId: string;
  email: string;
  fullName: string;
  partnerId: string;
}) {
  await prisma.$transaction(async (tx) => {
    const existing = await tx.user.findFirst({
      where: { id: params.userId },
      select: { id: true, organizationId: true },
    });

    if (existing) {
      if (existing.organizationId && existing.organizationId !== params.organizationId) {
        throw new PartnerInviteConflictError(
          `User already belongs to organization ${existing.organizationId}. ` +
          `Cross-tenant partner invites are not allowed.`,
        );
      }
      if (!existing.organizationId) {
        await tx.user.update({
          where: { id: params.userId },
          data: { organizationId: params.organizationId },
          select: { id: true },
        });
      }
    } else {
      await tx.user.create({
        data: {
          id: params.userId,
          organizationId: params.organizationId,
          email: params.email,
          fullName: params.fullName,
        },
        select: { id: true },
      });
    }

    const link = await tx.partnerUser.findFirst({
      where: { userId: params.userId },
      select: { id: true, partnerId: true },
    });

    if (link) {
      if (link.partnerId !== params.partnerId) {
        const [oldPartner, newPartner] = await Promise.all([
          tx.partner.findFirst({ where: { id: link.partnerId }, select: { organizationId: true } }),
          tx.partner.findFirst({ where: { id: params.partnerId }, select: { organizationId: true } }),
        ]);
        if (
          oldPartner?.organizationId &&
          newPartner?.organizationId &&
          oldPartner.organizationId !== newPartner.organizationId
        ) {
          throw new PartnerInviteConflictError(
            `Cross-tenant partner relink blocked: existing partner ${link.partnerId} ` +
            `is in org ${oldPartner.organizationId}, target partner ${params.partnerId} ` +
            `is in org ${newPartner.organizationId}.`,
          );
        }
        await tx.partnerUser.update({
          where: { id: link.id },
          data: { partnerId: params.partnerId },
        });
      }
      return;
    }

    await tx.partnerUser.create({
      data: { partnerId: params.partnerId, userId: params.userId },
    });
  });
}

export const POST = withApiGuc(async (request: NextRequest, { params }: { params: Promise<{ id: string }> }) => {
  try {
    const adminUser = await getUser();
    if (!adminUser) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    try {
      await requireAdmin(adminUser.id);
    } catch {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
  
    const { id: partnerId } = await params;
    // Partner is tenant-scoped. An Org A admin cannot invite a user
    // to an Org B partner.
    const orgId = await getActorOrganizationId(adminUser.id);
    const partner = await withTenantScope(orgId, (db) =>
      db.partner.findFirst({ where: { id: partnerId } }),
    );
    if (!partner) return NextResponse.json({ error: 'Partner not found' }, { status: 404 });
  
    const body = await request.json().catch(() => null);
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message ?? 'Invalid email' }, { status: 400 });
    }
  
    const email = parsed.data.email.toLowerCase().trim();
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://www.workforceap.org';
    const displayName = partner.contactName?.trim() || 'Partner User';
  
    let authUserId: string | null = null;
    let adoptedExistingAuth = false;
    let preexistingAuthLookupFailed = false;
    // Provider failures used to escape to the outer catch as a bare 500
    // "Internal server error" and the partner page showed nothing. Classify
    // them and answer with an "Invite not sent: …" reason (audit 2026-09-20).
    let supabase: ReturnType<typeof getSupabaseAdmin>;
    try {
      supabase = getSupabaseAdmin();
    } catch (error) {
      captureApiError(error, { route: 'admin/partners/invite', extra: { kind: 'unavailable', stage: 'client' } });
      return NextResponse.json(
        { error: describeAuthProviderFailure('unavailable', 'invite'), reason: 'unavailable' },
        { status: 503 },
      );
    }

    // Look up Auth before inviting: inviteUserByEmail can succeed while
    // returning an existing unconfirmed user (public signup that created Auth
    // then failed the User write). Rollback must not deleteUser that id.
    // provisionIntent.ts: only createUser proves this request minted Auth.
    let preexistingAuth: Awaited<ReturnType<typeof findSupabaseAuthUserByEmail>> = null;
    try {
      preexistingAuth = await findSupabaseAuthUserByEmail(supabase, email);
    } catch (err) {
      preexistingAuthLookupFailed = true;
      console.error('[admin/partners/invite] preexisting auth lookup failed', err);
    }
  
    try {
      const { data: inviteData, error: inviteError } = await supabase.auth.admin.inviteUserByEmail(email, {
        redirectTo: `${siteUrl}/partner`,
        data: { full_name: displayName },
      });
  
      if (!inviteError && inviteData.user?.id) {
        authUserId = inviteData.user.id;
        if (preexistingAuth?.id === authUserId) {
          adoptedExistingAuth = true;
        }
      } else {
        const inviteKind = inviteError ? classifyAuthProviderError(inviteError) : 'unknown';
        if (inviteKind === 'unavailable') {
          captureApiError(inviteError, { route: 'admin/partners/invite', extra: { kind: inviteKind, stage: 'invite' } });
          return NextResponse.json(
            { error: describeAuthProviderFailure('unavailable', 'invite'), reason: 'unavailable' },
            { status: 503 },
          );
        }
        authUserId =
          preexistingAuth?.id ??
          (await findSupabaseAuthUserByEmail(supabase, email, { perPage: 200, maxPages: 25 }))?.id ??
          null;
        if (authUserId) {
          adoptedExistingAuth = true;
        }
        if (!authUserId) {
          const kind = inviteKind === 'duplicate' ? 'unknown' : inviteKind;
          if (inviteError) captureApiError(inviteError, { route: 'admin/partners/invite', extra: { kind, stage: 'invite' } });
          return NextResponse.json(
            { error: describeAuthProviderFailure(kind, 'invite'), reason: kind },
            { status: authProviderFailureStatus(kind) },
          );
        }
      }
    } catch (error) {
      const kind = classifyAuthProviderError(error) === 'unavailable' ? 'unavailable' : 'unknown';
      console.error('[admin/partners/invite] provider call failed', error);
      captureApiError(error, { route: 'admin/partners/invite', extra: { kind, stage: 'provider', thrown: true } });
      return NextResponse.json(
        { error: describeAuthProviderFailure(kind, 'invite'), reason: kind },
        { status: kind === 'unavailable' ? 503 : 502 },
      );
    }
  
    try {
      await provisionPartnerInvite({
        userId: authUserId,
        organizationId: partner.organizationId,
        email,
        fullName: displayName,
        partnerId,
      });
    } catch (e) {
      if (e instanceof PartnerInviteConflictError) {
        return NextResponse.json({ error: 'User already belongs to another organization' }, { status: 409 });
      }
      console.error('Partner invite DB error:', e);
      const classification = await classifyFailedSignupProvision(authUserId, 'partner');
      switch (classification.kind) {
        case 'continue':
          // Lost commit ack: User + PartnerUser are already there. Keep Auth.
          break;
        case 'conflict':
          return NextResponse.json({ error: 'Failed to link partner user' }, { status: 500 });
        case 'lookup_failed':
          return NextResponse.json({ error: 'Failed to link partner user' }, { status: 500 });
        case 'unclaimed':
          // Only roll back Auth this request minted. Invite-success reuse and
          // a failed pre-invite lookup must keep the leftover login.
          if (!adoptedExistingAuth && !preexistingAuthLookupFailed) {
            await supabase.auth.admin.deleteUser(authUserId).catch((cleanupError) => {
              console.error('Failed to clean up auth user after partner invite DB error:', cleanupError);
            });
          }
          return NextResponse.json({ error: 'Failed to link partner user' }, { status: 500 });
        default: {
          const _exhaustive: never = classification;
          return _exhaustive;
        }
      }
    }
  
    void auditLog({ actorUserId: adminUser.id, action: 'admin_partner_user_invite', targetType: 'partner', targetId: partnerId, metadata: { email, userId: authUserId } }).catch(() => {});
    logAuditEvent({ user: { id: adminUser.id, role: 'admin' }, verb: 'invited', object: { type: 'PartnerInvite', id: partnerId }, result: { success: true, extensions: { email, userId: authUserId } } }).catch(() => {});
    return NextResponse.json({ ok: true, userId: authUserId });
  } catch (error) {
    console.error('/admin/partners/[id]/invite:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});
