import { prisma } from '@/lib/db/prisma';
import { crossTenantOK } from '@/lib/tenant/withTenantScope';
import {
  classifyMemberTrueInactivity,
  type InactivityVerdict,
  type TrueInactivityClassification,
} from '@/lib/member/trueInactivityClassifier';
import { resolveSafeCounselorAttribution } from '@/lib/counselor/safeAttribution';
import { recordNudgeSent } from '@/lib/cron/nudgeThrottle';
import {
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
  queuedAt: string;
  proposedKind: 'stuck' | 'come_back';
  verdict: InactivityVerdict;
  daysSinceAnyActivity: number;
  reasons: string[];
};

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
  proposedKind: 'stuck' | 'come_back';
  classification: TrueInactivityClassification;
  source: 'at_risk_alerts' | 'onboarding_stalls';
  tier?: 'red' | 'yellow' | 'onboarding_stall';
}): Promise<{ queued: boolean; reason?: 'already_queued_or_handled' | 'not_true_inactivity' }> {
  if (args.classification.verdict !== 'true_inactivity') {
    return { queued: false, reason: 'not_true_inactivity' };
  }

  const cutoff = new Date(Date.now() - HITL_WINDOW_MS);
  const existing = await prisma.memberEvent.findFirst({
    where: {
      userId: args.userId,
      entityType: HITL_ENTITY_TYPE,
      eventName: { in: [HITL_EVENT_QUEUED, ...HITL_RESOLUTION_EVENTS] },
      createdAt: { gte: cutoff },
    },
    select: { id: true },
  });
  if (existing) {
    return { queued: false, reason: 'already_queued_or_handled' };
  }

  await persistEvent(
    {
      userId: args.userId,
      eventName: HITL_EVENT_QUEUED,
      entityType: HITL_ENTITY_TYPE,
      entityId: args.proposedKind,
      metadata: {
        source: args.source,
        proposedKind: args.proposedKind,
        tier: args.tier ?? 'red',
        verdict: args.classification.verdict,
        daysSinceAnyActivity: args.classification.daysSinceAnyActivity,
        lastActivityAt: args.classification.lastActivityAt?.toISOString() ?? null,
        reasons: args.classification.reasons,
      },
    },
    prisma,
  );

  return { queued: true };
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
    orderBy: { createdAt: 'desc' },
    select: {
      userId: true,
      eventName: true,
      entityId: true,
      metadata: true,
      createdAt: true,
    },
    take: 500,
  });

  const decidedUsers = new Set<string>();
  for (const event of events) {
    if (decidedUsers.has(event.userId) || result.has(event.userId)) continue;
    if (event.eventName !== HITL_EVENT_QUEUED) {
      decidedUsers.add(event.userId);
      continue;
    }
    const meta = (event.metadata && typeof event.metadata === 'object' && !Array.isArray(event.metadata))
      ? (event.metadata as Record<string, unknown>)
      : {};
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
  alertId?: string;
}): Promise<ExecuteHitlOutreachResult> {
  const member = await crossTenantOK(() => prisma.user.findUnique({
    where: { id: args.memberId },
    select: {
      id: true,
      email: true,
      fullName: true,
      enrolledProgram: true,
      deletedAt: true,
    },
  }));
  if (!member || member.deletedAt) {
    return { ok: false, error: 'Member not found', status: 404 };
  }

  const firstName = firstNameOf(member.fullName);
  const program = member.enrolledProgram ? getProgramBySlug(member.enrolledProgram) : null;
  const programTitle = program ? getProgramDisplayTitle(program) : null;

  if (args.action === 'snooze_outreach' || args.action === 'dismiss_outreach') {
    const isSnooze = args.action === 'snooze_outreach';
    await persistEvent(
      {
        userId: member.id,
        eventName: isSnooze ? HITL_EVENT_SNOOZED : HITL_EVENT_DISMISSED,
        entityType: HITL_ENTITY_TYPE,
        entityId: args.alertId ?? member.id,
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

  const attribution = await resolveSafeCounselorAttribution(member.id, {
    explicitActorUserId: args.actorUserId,
  });

  if (args.action === 'send_momentum_email') {
    const sendResult = await sendMemberMomentumEmail({
      to: member.email.trim(),
      firstName,
      counselorName: attribution.displayName,
      programTitle,
      dashboardUrl: `${SITE_URL}/dashboard`,
    });
    if (!sendResult.ok) {
      return { ok: false, error: sendResult.error ?? 'Failed to send momentum email', status: sendResult.skipped ? 409 : 502 };
    }
    await persistEvent(
      {
        userId: member.id,
        eventName: HITL_EVENT_MOMENTUM_SENT,
        entityType: HITL_ENTITY_TYPE,
        entityId: args.alertId ?? member.id,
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

  // approve_stall_email — MUST re-verify live activity before dispatching!
  const live = await classifyMemberTrueInactivity(member.id);

  if (live.verdict === 'sync_unverified') {
    return {
      ok: true,
      action: args.action,
      outcome: 'blocked_sync_unverified',
      verdict: live.verdict,
      emailSent: false,
      message: `Stall email blocked: Coursera activity could not be verified (${live.reasons.join('; ')}). Check sync or send a momentum check-in instead.`,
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
    if (!downgraded.ok) {
      return { ok: false, error: downgraded.error ?? 'Failed to send downgraded momentum email', status: downgraded.skipped ? 409 : 502 };
    }
    await persistEvent(
      {
        userId: member.id,
        eventName: HITL_EVENT_DOWNGRADED_MOMENTUM,
        entityType: HITL_ENTITY_TYPE,
        entityId: args.alertId ?? member.id,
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

  const sendResult = await sendMemberStuckEmail({
    to: member.email.trim(),
    firstName,
    counselorName: attribution.displayName,
  });
  if (!sendResult.ok) {
    return { ok: false, error: sendResult.error ?? 'Failed to send stall email', status: sendResult.skipped ? 409 : 502 };
  }
  await persistEvent(
    {
      userId: member.id,
      eventName: HITL_EVENT_APPROVED_SENT,
      entityType: HITL_ENTITY_TYPE,
      entityId: args.alertId ?? member.id,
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
    kind: 'stuck',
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
