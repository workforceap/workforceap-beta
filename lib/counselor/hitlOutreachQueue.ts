import { prisma } from '@/lib/db/prisma';
import { withTenantScope } from '@/lib/tenant/withTenantScope';
import { interactiveTransactionsGuaranteed } from '@/lib/db/transactionPolicy';
import { MEMBER_ONLY_WHERE } from '@/lib/admin/memberOnlyWhere';
import { ACTIVE_AT_RISK_STATUSES } from '@/lib/member/atRiskStatuses';
import { VERIFIED_INACTIVITY_FACTOR } from '@/lib/member/atRiskScoring';
import { currentOrganizationEnrollments } from '@/lib/member/currentOrganizationEnrollments';
import { resolveTrainingProgressAssignment } from '@/lib/member/trainingProgress';
import type { Prisma } from '@prisma/client';
import {
  classifyMemberTrueInactivity,
  type InactivityVerdict,
  type TrueInactivityClassification,
} from '@/lib/member/trueInactivityClassifier';
import { resolveSafeCounselorAttribution } from '@/lib/counselor/safeAttribution';
import { recordNudgeSent } from '@/lib/cron/nudgeThrottle';
import {
  sendMemberComeBackEmail,
  sendMemberMomentumEmail,
  sendMemberStuckEmail,
} from '@/lib/email';
import { persistEvent } from '@/lib/events/track';
import { getProgramDisplayTitle, getProgramBySlug } from '@/lib/content/programs';

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://www.workforceap.org';
const HITL_ENTITY_TYPE = 'hitl_outreach';
const HITL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const HITL_EVENT_QUEUED = 'hitl_outreach_queued';
export const HITL_EVENT_APPROVED_SENT = 'hitl_outreach_approved_sent';
export const HITL_EVENT_DOWNGRADED_MOMENTUM = 'hitl_outreach_downgraded_momentum';
export const HITL_EVENT_MOMENTUM_SENT = 'hitl_outreach_momentum_sent';
export const HITL_EVENT_SNOOZED = 'hitl_outreach_snoozed';
export const HITL_EVENT_DISMISSED = 'hitl_outreach_dismissed';

export const HITL_RESOLUTION_EVENTS = [
  'hitl_outreach_claimed',
  HITL_EVENT_APPROVED_SENT,
  HITL_EVENT_DOWNGRADED_MOMENTUM,
  HITL_EVENT_MOMENTUM_SENT,
  HITL_EVENT_SNOOZED,
  HITL_EVENT_DISMISSED,
] as const;

export type HitlOutreachAction =
  | 'approve_stall_email'
  | 'send_momentum_email'
  | 'snooze_outreach'
  | 'dismiss_outreach';

export type HitlOutreachState = {
  queueId: string;
  alertId: string;
  queuedAt: string;
  proposedKind: 'stuck' | 'come_back';
  verdict: InactivityVerdict;
  daysSinceAnyActivity: number;
  reasons: string[];
};

// Both paths acquire the same per-member transaction lock. A decision is
// durably claimed before contacting the mail provider: even a timeout leaves
// an auditable claim, not permission to replay an uncertain delivery.
async function lockOutreach(tx: Prisma.TransactionClient, userId: string) {
  if (!interactiveTransactionsGuaranteed()) throw new Error('Outreach requires interactive transactions');
  const key = `hitl-outreach:${userId}`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

const outreachAssignmentSelect = {
  organizationId: true,
  enrolledProgram: true,
  courseEnrollments: {
    orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
    select: { organizationId: true, programSlug: true, curriculumVersion: true, isPrimary: true },
  },
} satisfies Prisma.UserSelect;

function currentOutreachProgram(member: Prisma.UserGetPayload<{ select: typeof outreachAssignmentSelect }>) {
  const current = currentOrganizationEnrollments(member);
  if (current.foreignOnly) return null;
  return resolveTrainingProgressAssignment(current.enrolledProgram, current.enrollments).programSlug;
}

async function currentOutreachMember(tx: Prisma.TransactionClient, userId: string, organizationId: string) {
  const member = await withTenantScope(organizationId, (db) => db.user.findFirst({
    where: { id: userId, deletedAt: null, notificationsReminders: true, ...MEMBER_ONLY_WHERE },
    select: {
      id: true, fullName: true, email: true, ...outreachAssignmentSelect,
    },
  }), tx);
  if (!member) return null;
  const programSlug = currentOutreachProgram(member);
  return programSlug ? { ...member, programSlug } : null;
}

function latestOutreach(tx: Prisma.TransactionClient, userId: string, cutoff: Date) {
  return tx.memberEvent.findFirst({
    where: {
      userId, entityType: HITL_ENTITY_TYPE,
      eventName: { in: [HITL_EVENT_QUEUED, ...HITL_RESOLUTION_EVENTS] },
      createdAt: { gte: cutoff },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, eventName: true, entityId: true, metadata: true, createdAt: true },
  });
}

// The database defaults createdAt to the transaction start. Lock waiters
// can share a millisecond (or start earlier); a random UUID must never put
// a consumed decision back on top. Order only the row we just inserted.
async function appendOutreachAfter(
  tx: Prisma.TransactionClient,
  previous: { createdAt: Date },
  data: Parameters<typeof persistEvent>[0],
) {
  const next = await persistEvent(data, tx);
  if (next.createdAt <= previous.createdAt) {
    await tx.memberEvent.update({
      where: { id: next.id },
      data: { createdAt: new Date(previous.createdAt.getTime() + 1) },
    });
  }
  return next.id;
}

/**
 * Queue a `true_inactivity` member for counselor HITL outreach review in
 * `/counselor/at-risk` without sending any member email and without writing
 * per-member staff notifications (the cron sends at most one digest
 * notification per counselor per run).
 *
 * Idempotent within the 7-day window: skips members who already have a
 * queued or recently resolved/snoozed HITL outreach event.
 */
export async function queueHitlOutreachCandidate(args: {
  userId: string;
  organizationId: string;
  proposedKind: 'stuck' | 'come_back';
  classification: TrueInactivityClassification;
  source: 'at_risk_alerts' | 'onboarding_stalls';
  tier?: 'red' | 'yellow' | 'onboarding_stall';
}): Promise<{ queued: boolean; reason?: 'already_queued_or_handled' | 'not_true_inactivity' | 'ineligible' }> {
  if (args.classification.verdict !== 'true_inactivity') {
    return { queued: false, reason: 'not_true_inactivity' };
  }

  return prisma.$transaction(async (tx) => {
    await lockOutreach(tx, args.userId);
    const cutoff = new Date(Date.now() - HITL_WINDOW_MS);
    if (await latestOutreach(tx, args.userId, cutoff)) {
      return { queued: false, reason: 'already_queued_or_handled' } as const;
    }
    const member = await currentOutreachMember(tx, args.userId, args.organizationId);
    if (!member) return { queued: false, reason: 'ineligible' } as const;

    // The dashboard reads saved cases only. Reuse its representative case,
    // or open one with the verified 14-day factor (no synthetic critical score).
    const findCase = () => tx.atRiskAlert.findFirst({
      where: { userId: args.userId, status: { in: [...ACTIVE_AT_RISK_STATUSES] } },
      orderBy: [{ score: 'desc' }, { updatedAt: 'desc' }, { id: 'asc' }],
      select: { id: true },
    });
    let alert = await findCase();
    if (!alert) {
      // The scorer can open a case at the same moment. A unique violation would
      // abort this transaction, so skip the insert and use the case that won.
      await tx.atRiskAlert.createMany({
        data: [{
          userId: args.userId, status: 'open', score: VERIFIED_INACTIVITY_FACTOR.weight,
          factors: [VERIFIED_INACTIVITY_FACTOR],
        }],
        skipDuplicates: true,
      });
      alert = await findCase();
    }
    if (!alert) return { queued: false, reason: 'ineligible' } as const;
    await persistEvent({
      userId: args.userId, eventName: HITL_EVENT_QUEUED,
      entityType: HITL_ENTITY_TYPE, entityId: alert.id,
      metadata: {
        source: args.source, proposedKind: args.proposedKind, programSlug: member.programSlug,
        organizationId: member.organizationId, tier: args.tier ?? 'red',
        verdict: args.classification.verdict,
        daysSinceAnyActivity: args.classification.daysSinceAnyActivity,
        lastActivityAt: args.classification.lastActivityAt?.toISOString() ?? null,
        reasons: args.classification.reasons,
      },
    }, tx);
    return { queued: true };
  });
}

/**
 * Load pending (queued within 7d and not yet resolved/snoozed/dismissed) HITL
 * outreach state for a batch of member IDs.
 */
export async function loadPendingHitlOutreachByUserId(
  userIds: readonly string[],
): Promise<Map<string, HitlOutreachState>> {
  const result = new Map<string, HitlOutreachState>();
  if (userIds.length === 0) return result;
  const cutoff = new Date(Date.now() - HITL_WINDOW_MS);

  const events = await prisma.memberEvent.findMany({
    where: {
      userId: { in: [...userIds] },
      entityType: HITL_ENTITY_TYPE,
      eventName: { in: [HITL_EVENT_QUEUED, ...HITL_RESOLUTION_EVENTS] },
      createdAt: { gte: cutoff },
    },
    // Pick the latest decision per member before checking whether it is
    // still pending. A page-wide row cap lets repeated retries hide peers.
    distinct: ['userId'],
    orderBy: [{ userId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      userId: true,
      user: {
        select: {
          notificationsReminders: true, deletedAt: true, ...outreachAssignmentSelect,
        },
      },
      eventName: true,
      entityId: true,
      metadata: true,
      createdAt: true,
    },
  });

  for (const event of events) {
    if (event.eventName !== HITL_EVENT_QUEUED || !event.entityId) continue;
    const meta = (event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata))
      ? (event.metadata as Record<string, unknown>)
      : {};
    // Older decisions used the template kind as entityId. Never infer an
    // alert or replay authority for an event without its original binding.
    if (!event.id || !meta.organizationId || !meta.programSlug) continue;
    // A saved alert can outlive consent or a training assignment. Hide its
    // stale decision only; the action still verifies eligibility under lock.
    const member = event.user;
    if (!member.notificationsReminders || member.deletedAt || member.organizationId !== meta.organizationId) continue;
    if (currentOutreachProgram(member) !== meta.programSlug) continue;
    const proposedKind = meta.proposedKind === 'come_back' ? 'come_back' : 'stuck';
    const verdict: InactivityVerdict =
      meta.verdict === 'making_progress' || meta.verdict === 'sync_unverified'
        ? meta.verdict
        : 'true_inactivity';
    const daysSinceAnyActivity =
      typeof meta.daysSinceAnyActivity === 'number' && Number.isFinite(meta.daysSinceAnyActivity)
        ? meta.daysSinceAnyActivity
        : 0;
    const reasons = Array.isArray(meta.reasons)
      ? meta.reasons.filter((r): r is string => typeof r === 'string')
      : [];
    result.set(event.userId, {
      queueId: event.id,
      alertId: event.entityId,
      queuedAt: event.createdAt.toISOString(),
      proposedKind,
      verdict,
      daysSinceAnyActivity,
      reasons,
    });
  }

  return result;
}

function firstNameOf(fullName: string | null | undefined): string {
  const first = fullName?.trim().split(/\s+/)[0];
  return first || 'there';
}

export type ExecuteHitlOutreachResult =
  | {
      ok: true;
      action: HitlOutreachAction;
      outcome: 'sent_stall' | 'downgraded_to_momentum' | 'sent_momentum' | 'snoozed' | 'dismissed' | 'blocked_sync_unverified';
      verdict?: InactivityVerdict;
      emailSent: boolean;
      message: string;
    }
  | { ok: false; error: string; status: number };

/**
 * Execute a counselor/admin HITL outreach decision on an at-risk member.
 *
 * Key safety invariant:
 *  - On `approve_stall_email`, re-runs live {@link classifyMemberTrueInactivity}
 *    at send time! If the learner has since started making progress, it
 *    automatically downgrades to the positive momentum template instead of
 *    sending a false "Let's get unstuck" accusation. If Coursera sync is
 *    unverified, it refuses to send the stall email and returns a safe message.
 */
export async function executeHitlOutreachAction(args: {
  actorUserId: string;
  memberId: string;
  action: HitlOutreachAction;
  alertId: string;
  queueId: string;
  organizationId: string | null;
}): Promise<ExecuteHitlOutreachResult> {
  const claim = await prisma.$transaction(async (tx) => {
    await lockOutreach(tx, args.memberId);
    const cutoff = new Date(Date.now() - HITL_WINDOW_MS);
    const pending = await latestOutreach(tx, args.memberId, cutoff);
    if (!args.alertId || !args.queueId || pending?.eventName !== HITL_EVENT_QUEUED || pending.id !== args.queueId ||
        pending.entityId !== args.alertId) return null;
    const meta = pending.metadata;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
    const retry = typeof meta.retryOfClaimId === 'string' && meta.retryOfClaimId.length > 0 &&
      (meta.verdict === 'sync_unverified' || meta.verdict === 'making_progress');
    if (meta.verdict !== 'true_inactivity' && !retry) return null;
    if (typeof meta.organizationId !== 'string' || !meta.organizationId) return null;
    const member = await currentOutreachMember(tx, args.memberId, args.organizationId ?? meta.organizationId);
    if (!member || (args.organizationId && member.organizationId !== args.organizationId) ||
        member.programSlug !== meta.programSlug || member.organizationId !== meta.organizationId) return null;

    const sending = args.action === 'approve_stall_email' || args.action === 'send_momentum_email';
    if (sending && (!member.email?.trim() || await tx.memberNudgeLog.findFirst({
      where: { userId: member.id, sentAt: { gte: cutoff } }, select: { id: true },
    }))) return null;

    const dismissed = args.action === 'dismiss_outreach';
    const changed = await tx.atRiskAlert.updateMany({
      where: { id: args.alertId, userId: member.id, status: { in: [...ACTIVE_AT_RISK_STATUSES] } },
      data: dismissed
        ? { status: 'resolved', resolvedAt: new Date() }
        : { status: 'acknowledged', acknowledgedAt: new Date(), counselorId: args.actorUserId },
    });
    if (changed.count !== 1) return null;
    const claimId = await appendOutreachAfter(tx, pending, {
      userId: member.id, eventName: 'hitl_outreach_claimed', entityType: HITL_ENTITY_TYPE,
      entityId: args.alertId,
      metadata: { actorUserId: args.actorUserId, action: args.action, queueId: args.queueId },
    });
    return { member, claimId, meta };
  });

  if (!claim) {
    return { ok: false, status: 409, error: 'Outreach is no longer pending or eligible. Refresh the queue.' };
  }
  const { member } = claim;
  if (args.action === 'snooze_outreach' || args.action === 'dismiss_outreach') {
    const isSnooze = args.action === 'snooze_outreach';
    await persistEvent(
      {
        userId: member.id,
        eventName: isSnooze ? HITL_EVENT_SNOOZED : HITL_EVENT_DISMISSED,
        entityType: HITL_ENTITY_TYPE,
        entityId: args.alertId,
        metadata: { actorUserId: args.actorUserId, action: args.action },
      },
      prisma,
    );
    await recordNudgeSent({
      userId: member.id,
      tier: 'hitl',
      kind: isSnooze ? 'hitl_snoozed' : 'hitl_dismissed',
      reasons: { actorUserId: args.actorUserId },
    });
    return {
      ok: true,
      action: args.action,
      outcome: isSnooze ? 'snoozed' : 'dismissed',
      emailSent: false,
      message: isSnooze
        ? 'Outreach snoozed for 7 days. No email was sent.'
        : 'Outreach dismissed. No email was sent.',
    };
  }

  if (!member.email?.trim()) {
    return { ok: false, error: 'Member has no email address on file', status: 400 };
  }

  // Only a proven non-send may reopen this exact claim. The new event
  // supplies a new decision ID without calling cron or creating a digest.
  const reopen = async (
    reason: 'sync_unverified' | 'preflight_failed' | 'recipient_skipped',
    live?: TrueInactivityClassification,
  ) => prisma.$transaction(async (tx) => {
    await lockOutreach(tx, member.id);
    const cutoff = new Date(Date.now() - HITL_WINDOW_MS);
    const current = await latestOutreach(tx, member.id, cutoff);
    if (!current || current.id !== claim.claimId || current.eventName !== 'hitl_outreach_claimed' ||
        current.entityId !== args.alertId) return;
    const eligible = await currentOutreachMember(tx, member.id, member.organizationId);
    if (!eligible?.email?.trim() || eligible.id !== member.id || eligible.organizationId !== member.organizationId ||
        eligible.programSlug !== member.programSlug) return;
    if (await tx.memberNudgeLog.findFirst({
      where: { userId: member.id, sentAt: { gte: cutoff } }, select: { id: true },
    })) return;
    if (!await tx.atRiskAlert.findFirst({
      where: { id: args.alertId, userId: member.id, status: { in: [...ACTIVE_AT_RISK_STATUSES] } },
      select: { id: true },
    })) return;

    await appendOutreachAfter(tx, current, {
      userId: member.id, eventName: HITL_EVENT_QUEUED, entityType: HITL_ENTITY_TYPE, entityId: args.alertId,
      metadata: {
        ...claim.meta, retryOfClaimId: claim.claimId, retryReason: reason,
        ...(live && {
          verdict: live.verdict, reasons: live.reasons, daysSinceAnyActivity: live.daysSinceAnyActivity,
          lastActivityAt: live.lastActivityAt?.toISOString() ?? null,
        }),
      },
    });
  });

  const prepare = async () => {
    const firstName = firstNameOf(member.fullName);
    const program = getProgramBySlug(member.programSlug);
    const programTitle = program ? getProgramDisplayTitle(program) : null;
    const attribution = await resolveSafeCounselorAttribution(member.id, {
      explicitActorUserId: args.actorUserId, organizationId: member.organizationId,
    });
    const live = args.action === 'send_momentum_email' ? null
      : await classifyMemberTrueInactivity(member.id, { organizationId: member.organizationId, skipCache: true });
    return { firstName, programTitle, attribution, live };
  };
  // Never catch provider calls, delivery timeouts or post-send writes here.
  const { firstName, programTitle, attribution, live } = await prepare().catch(async (error) => {
    await reopen('preflight_failed');
    throw error;
  });

  if (live === null) {
    const sendResult = await sendMemberMomentumEmail({
      to: member.email.trim(),
      firstName,
      counselorName: attribution.displayName,
      programTitle,
      dashboardUrl: `${SITE_URL}/dashboard`,
    });
    if (!sendResult.ok || sendResult.skipped) {
      if (sendResult.skipped === true) await reopen('recipient_skipped');
      return { ok: false, error: sendResult.error ?? 'Failed to send momentum email', status: sendResult.skipped ? 409 : 502 };
    }
    await persistEvent(
      {
        userId: member.id,
        eventName: HITL_EVENT_MOMENTUM_SENT,
        entityType: HITL_ENTITY_TYPE,
        entityId: args.alertId,
        metadata: { actorUserId: args.actorUserId, attributedTo: attribution.displayName },
      },
      prisma,
    );
    await recordNudgeSent({
      userId: member.id,
      tier: 'green',
      kind: 'momentum',
      reasons: { actorUserId: args.actorUserId },
    });
    return {
      ok: true,
      action: args.action,
      outcome: 'sent_momentum',
      emailSent: true,
      message: 'Momentum check-in email sent.',
    };
  }

  if (live.verdict === 'sync_unverified') {
    await reopen('sync_unverified', live);
    return {
      ok: true,
      action: args.action,
      outcome: 'blocked_sync_unverified',
      verdict: live.verdict,
      emailSent: false,
      message: `Stall email blocked: Coursera activity could not be verified (${live.reasons.join('; ')}). Check sync before considering further outreach.`,
    };
  }

  if (live.verdict === 'making_progress') {
    const downgraded = await sendMemberMomentumEmail({
      to: member.email.trim(),
      firstName,
      counselorName: attribution.displayName,
      programTitle,
      dashboardUrl: `${SITE_URL}/dashboard`,
    });
    if (!downgraded.ok || downgraded.skipped) {
      if (downgraded.skipped === true) await reopen('recipient_skipped', live);
      return { ok: false, error: downgraded.error ?? 'Failed to send downgraded momentum email', status: downgraded.skipped ? 409 : 502 };
    }
    await persistEvent(
      {
        userId: member.id,
        eventName: HITL_EVENT_DOWNGRADED_MOMENTUM,
        entityType: HITL_ENTITY_TYPE,
        entityId: args.alertId,
        metadata: {
          actorUserId: args.actorUserId,
          verdict: live.verdict,
          activeSources: live.activeSources,
          reasons: live.reasons,
          attributedTo: attribution.displayName,
        },
      },
      prisma,
    );
    await recordNudgeSent({
      userId: member.id,
      tier: 'green',
      kind: 'momentum_downgraded',
      reasons: live.reasons,
    });
    return {
      ok: true,
      action: args.action,
      outcome: 'downgraded_to_momentum',
      verdict: live.verdict,
      emailSent: true,
      message: 'Live check found recent progress — sent the positive momentum check-in instead of the stall email.',
    };
  }

  const recipient = { to: member.email.trim(), firstName, counselorName: attribution.displayName };
  const sendResult = claim.meta.proposedKind === 'come_back'
    ? await sendMemberComeBackEmail({ ...recipient, nextBestActionUrl: `${SITE_URL}/dashboard` })
    : await sendMemberStuckEmail(recipient);
  if (!sendResult.ok || sendResult.skipped) {
    if (sendResult.skipped === true) await reopen('recipient_skipped', live);
    return { ok: false, error: sendResult.error ?? 'Failed to send stall email', status: sendResult.skipped ? 409 : 502 };
  }
  await persistEvent(
    {
      userId: member.id,
      eventName: HITL_EVENT_APPROVED_SENT,
      entityType: HITL_ENTITY_TYPE,
      entityId: args.alertId,
      metadata: {
        actorUserId: args.actorUserId,
        verdict: live.verdict,
        daysSinceAnyActivity: live.daysSinceAnyActivity,
        reasons: live.reasons,
        attributedTo: attribution.displayName,
      },
    },
    prisma,
  );
  await recordNudgeSent({
    userId: member.id,
    tier: 'red',
    kind: claim.meta.proposedKind === 'come_back' ? 'come_back' : 'stuck',
    reasons: live.reasons,
  });
  return {
    ok: true,
    action: args.action,
    outcome: 'sent_stall',
    verdict: live.verdict,
    emailSent: true,
    message: 'Verified inactivity — stall outreach email sent.',
  };
}
