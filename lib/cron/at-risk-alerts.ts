/**
 * At-risk notification + member retention nudge helpers.
 *
 * `runAtRiskCounselorAlerts` is THE at-risk email (WAP-30 / TODO-006). It runs
 * weekly from `/api/cron/at-risk-alerts` (Monday 13:07 UTC — cadence chosen
 * by Mike 2026-09-20) and never scores anyone itself: it reads the
 * `AtRiskAlert` rows the nightly `/api/cron/at-risk-check` persisted, so the
 * email, both command centers and the at-risk dashboard describe the same
 * risk picture. CRITICAL members are grouped by assigned counselor, one
 * batched email per counselor; members with no active counselor go to the
 * staff fallback inbox (`AT_RISK_DIGEST_EMAILS`, else the admin alert list)
 * instead of being dropped. Dedup: a member whose alert was notified within
 * the last 24h is skipped. The former separate "digest" email is gone — one
 * scorer, one sender, one schedule.
 *
 * `runMemberRetentionNudges` (G5 green/yellow/red nudges to MEMBERS) is a
 * different question and shares the weekly route.
 */

import { prisma } from '@/lib/db/prisma';
import { withTenantScope } from '@/lib/tenant/withTenantScope';
import { CRON_SCOPED_LOOKUP_CAP } from '@/lib/db/scanCaps';
import { MEMBER_ONLY_WHERE } from '@/lib/admin/memberOnlyWhere';
import {
  buildMemberClassificationInput,
  classifyMember,
  loadPersistedAtRiskScores,
  getRiskLevel,
  THRESHOLDS,
  type AtRiskScore,
  type AtRiskTier,
  type ClassifyMemberResult,
} from '@/lib/member/atRiskScoring';
import { classifyMemberTrueInactivity } from '@/lib/member/trueInactivityClassifier';
import { queueHitlOutreachCandidate } from '@/lib/counselor/hitlOutreachQueue';
import { createNotification } from '@/lib/notifications/create';
import {
  getAtRiskDigestRecipients,
  sendCounselorAtRiskAlertEmail,
  sendMemberCheckInEmail,
} from '@/lib/email';
import type { createBulkEmailCronPacer } from '@/lib/email/pacing';
import { isRecipientSkipReason } from '@/lib/email/send';

type BulkEmailCronPacer = ReturnType<typeof createBulkEmailCronPacer>;

const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || 'https://www.workforceap.org';
const NUDGE_COOLDOWN_DAYS = 7;
const NUDGE_COOLDOWN_MS = NUDGE_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

// Bounded-concurrency batch size. Each candidate requires a classification
// pass (Prisma lookup + external B4B/Coursera HTTP call) plus a cooldown
// check and possibly an email send, so members are processed in small
// batches rather than one-at-a-time (too slow for 500 members) or all at
// once (risk of overwhelming the external API / DB pool / email provider).
const NUDGE_BATCH_SIZE = 15;

type NudgeKind = 'check_in' | 'come_back' | 'stuck';

function firstNameOf(fullName: string | null | undefined): string {
  if (!fullName) return 'there';
  const trimmed = fullName.trim().split(/\s+/)[0];
  return trimmed || 'there';
}

function chooseNudge(
  classification: ClassifyMemberResult,
): { kind: NudgeKind; tier: AtRiskTier } | null {
  if (classification.tier === 'green') return null;
  const stuck = classification.reasons.some(
    (r) =>
      r.toLowerCase().includes('stalled') ||
      r.toLowerCase().includes('coursera progress'),
  );
  if (classification.tier === 'red') {
    // 14d+ stall or no login >=14 → stuck; else come_back
    const heavy =
      classification.daysSinceLogin >= 14 ||
      classification.reasons.some((r) => /14 days|stalled for/i.test(r));
    if (heavy || stuck) return { kind: 'stuck', tier: 'red' };
    return { kind: 'come_back', tier: 'red' };
  }
  // yellow
  return { kind: 'check_in', tier: 'yellow' };
}

export type RetentionNudgeResult = {
  success: boolean;
  scanned: number;
  sentCheckIn: number;
  sentComeBack: number;
  sentStuck: number;
  queuedForHitl: number;
  suppressedMakingProgress: number;
  suppressedSyncUnverified: number;
  counselorDigestsSent: number;
  skippedCooldown: number;
  skippedNoEmail: number;
  errors: number;
  skippedPacing: number;
  skippedFixture: number;
};

/**
 * G5 retention loop with HITL gate:
 *  - `stuck` and `come_back` emails are NEVER sent unattended.
 *  - Every candidate is verified with multi-signal `classifyMemberTrueInactivity`:
 *    `making_progress` and `sync_unverified` are suppressed silently (no email,
 *    no queue item).
 *  - Only `true_inactivity` members are queued in the counselor HITL queue
 *    (`/counselor/at-risk`), emitting at most ONE digest Notification per
 *    verified active counselor per cron run.
 *  - Yellow `check_in` respects the shared 7-day cooldown via `MemberNudgeLog`.
 */
export async function runMemberRetentionNudges(pacer: BulkEmailCronPacer): Promise<RetentionNudgeResult> {
  const candidates = await prisma.user.findMany({
    take: 500,
    where: {
      deletedAt: null,
      notificationsReminders: true,
      ...MEMBER_ONLY_WHERE,
      AND: [
        {
          OR: [
            { enrolledProgram: { not: null } },
            { courseEnrollments: { some: {} } },
          ],
        },
        // Never-placed members get the full G5 retention loop. Placed members
        // are normally excluded (they have a counselor-tracked placement
        // journey instead), but a placement marked separated/not-retained
        // means the member is effectively back in the job search — they
        // should re-enter this loop rather than being permanently excluded
        // just because a PlacementRecord row exists. Audit: job-loss
        // re-activation (2026-07-03).
        {
          OR: [
            { placementRecord: null },
            {
              placementRecord: {
                OR: [{ retentionStatus: 'separated' }, { retentionDecision: 'not_retained' }],
              },
            },
          ],
        },
      ],
    },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      email: true,
      fullName: true,
      organizationId: true,
      counselorAssignments: {
        where: {
          active: true,
          counselor: {
            active: true,
            user: { deletedAt: null },
          },
        },
        orderBy: { assignedAt: 'desc' },
        take: 1,
        select: {
          counselor: {
            select: {
              userId: true,
              user: { select: { fullName: true, organizationId: true } },
            },
          },
        },
      },
    },
  });

  let scanned = 0;
  let sentCheckIn = 0;
  const sentComeBack = 0;
  const sentStuck = 0;
  let queuedForHitl = 0;
  let suppressedMakingProgress = 0;
  let suppressedSyncUnverified = 0;
  let counselorDigestsSent = 0;
  let skippedCooldown = 0;
  let skippedNoEmail = 0;
  let errors = 0;
  let skippedPacing = 0;
  let skippedFixture = 0;

  const cooldownCutoff = new Date(Date.now() - NUDGE_COOLDOWN_MS);
  const queuedByCounselorUserId = new Map<string, number>();
  const unassignedQueuedByOrgId = new Map<string, number>();

  type NudgeOutcome = {
    skippedNoEmail?: boolean;
    errors?: number;
    skippedCooldown?: boolean;
    sentCheckIn?: boolean;
    queuedForHitl?: boolean;
    suppressedMakingProgress?: boolean;
    suppressedSyncUnverified?: boolean;
    skippedPacing?: boolean;
    skippedFixture?: boolean;
  };

  const processMember = async (
    member: (typeof candidates)[number],
  ): Promise<NudgeOutcome> => {
    if (!member.email) {
      return { skippedNoEmail: true };
    }

    let classification: ClassifyMemberResult;
    try {
      const input = await buildMemberClassificationInput(member.id);
      classification = classifyMember(input);
    } catch (err) {
      console.error(`[retention-nudges] classify failed for ${member.id}:`, err);
      return { errors: 1 };
    }

    const choice = chooseNudge(classification);
    if (!choice) return {};

    // Cooldown: one re-engagement email per member per window, whatever
    // sent it. `MemberNudgeLog` is shared with inactive-nudge ("We Miss
    // You"), so a member nudged there this week does not also get "Let's
    // get unstuck" (213 re-engagement emails to 135 members on 2026-09-14).
    const recent = await prisma.memberNudgeLog.findFirst({
      where: {
        userId: member.id,
        sentAt: { gte: cooldownCutoff },
      },
      select: { id: true },
    });
    if (recent) {
      return { skippedCooldown: true };
    }

    // Verify true inactivity across ALL portal + Coursera + AI + Skill Mission
    // signals before queueing HITL outreach or sending any automated check-in.
    let trueInactivity;
    try {
      trueInactivity = await classifyMemberTrueInactivity(member.id);
    } catch (err) {
      console.error(`[retention-nudges] true inactivity check failed for ${member.id}:`, err);
      return { suppressedSyncUnverified: true };
    }

    if (trueInactivity.verdict === 'making_progress') {
      return { suppressedMakingProgress: true };
    }
    if (trueInactivity.verdict === 'sync_unverified') {
      return { suppressedSyncUnverified: true };
    }

    const firstName = firstNameOf(member.fullName);

    // HITL GATE: `stuck` and `come_back` NEVER send unattended.
    if (choice.kind === 'stuck' || choice.kind === 'come_back') {
      try {
        const queued = await queueHitlOutreachCandidate({
          userId: member.id,
          proposedKind: choice.kind,
          classification: trueInactivity,
          source: 'at_risk_alerts',
          tier: choice.tier === 'red' ? 'red' : 'yellow',
        });
        if (queued.queued) {
          // Ensure an open/acknowledged AtRiskAlert exists so the queued HITL
          // outreach row is actually visible on /counselor/at-risk.
          try {
            const existingAlert = await prisma.atRiskAlert.findFirst?.({
              where: {
                userId: member.id,
                status: { in: ['open', 'acknowledged'] },
              },
              select: { id: true },
            });
            if (!existingAlert && prisma.atRiskAlert.create) {
              await prisma.atRiskAlert.create({
                data: {
                  userId: member.id,
                  score: choice.tier === 'red' ? THRESHOLDS.CRITICAL : THRESHOLDS.HIGH,
                  factors: trueInactivity.reasons.map((description) => ({
                    name: 'TRUE_INACTIVITY_VERIFIED',
                    weight: choice.tier === 'red' ? THRESHOLDS.CRITICAL : THRESHOLDS.HIGH,
                    description,
                  })) as any,
                  status: 'open',
                },
              });
            }
          } catch (alertErr) {
            console.error(`[retention-nudges] ensure alert failed for ${member.id}:`, alertErr);
          }

          const assignment = member.counselorAssignments[0]?.counselor;
          if (assignment?.userId && assignment.user?.organizationId === member.organizationId) {
            queuedByCounselorUserId.set(
              assignment.userId,
              (queuedByCounselorUserId.get(assignment.userId) ?? 0) + 1,
            );
          } else if (member.organizationId) {
            unassignedQueuedByOrgId.set(
              member.organizationId,
              (unassignedQueuedByOrgId.get(member.organizationId) ?? 0) + 1,
            );
          }
          return { queuedForHitl: true };
        }
        return { skippedCooldown: true };
      } catch (err) {
        console.error(`[retention-nudges] hitl queue failed for ${member.id}:`, err);
        return { errors: 1 };
      }
    }

    // Yellow `check_in` — only sent after true_inactivity verification passes.
    let sent = false;
    const outcome: NudgeOutcome = {};
    try {
      const result = await pacer.run(() => sendMemberCheckInEmail({
        to: member.email,
        firstName,
        dashboardUrl: `${SITE_URL}/dashboard`,
      }));
      if ('skipped' in result) return isRecipientSkipReason(result.error)
        ? { skippedFixture: true }
        : { skippedPacing: true };
      if (result.ok) {
        outcome.sentCheckIn = true;
        sent = true;
      } else outcome.errors = 1;
    } catch (err) {
      console.error(`[retention-nudges] send failed for ${member.id}:`, err);
      outcome.errors = 1;
    }

    if (sent) {
      try {
        await prisma.memberNudgeLog.create({
          data: {
            userId: member.id,
            tier: choice.tier,
            kind: choice.kind,
            reasons: classification.reasons as unknown as object,
          },
        });
      } catch (err) {
        console.error(`[retention-nudges] log write failed for ${member.id}:`, err);
      }
    }

    return outcome;
  };

  for (let i = 0; i < candidates.length; i += NUDGE_BATCH_SIZE) {
    const batch = candidates.slice(i, i + NUDGE_BATCH_SIZE);
    const outcomes = await Promise.all(batch.map(processMember));
    for (const outcome of outcomes) {
      scanned++;
      if (outcome.skippedNoEmail) skippedNoEmail++;
      if (outcome.skippedCooldown) skippedCooldown++;
      if (outcome.sentCheckIn) sentCheckIn++;
      if (outcome.queuedForHitl) queuedForHitl++;
      if (outcome.suppressedMakingProgress) suppressedMakingProgress++;
      if (outcome.suppressedSyncUnverified) suppressedSyncUnverified++;
      if (outcome.errors) errors += outcome.errors;
      if (outcome.skippedPacing) skippedPacing++;
      if (outcome.skippedFixture) skippedFixture++;
    }
  }

  // Fallback: for unowned carryovers (no active counselor assignment), roll
  // their count into active org admins so nobody gets queued with zero owner.
  for (const [orgId, count] of unassignedQueuedByOrgId) {
    try {
      const admins = await withTenantScope(orgId, (db) => db.user.findMany({
        where: {
          organizationId: orgId,
          deletedAt: null,
          OR: [
            { profile: { role: { in: ['admin', 'super_admin'] } } },
            { userRoles: { some: { role: { name: { in: ['admin', 'super_admin'] } } } } },
          ],
        },
        select: { id: true },
        take: 25,
      }));
      for (const admin of admins) {
        queuedByCounselorUserId.set(
          admin.id,
          (queuedByCounselorUserId.get(admin.id) ?? 0) + count,
        );
      }
    } catch (err) {
      console.error(`[retention-nudges] admin fallback lookup failed for org ${orgId}:`, err);
    }
  }

  // Send AT MOST ONE digest Notification per counselor/admin per cron run (never spam per member).
  for (const [counselorUserId, count] of queuedByCounselorUserId) {
    try {
      await createNotification({
        userId: counselorUserId,
        type: 'task_assigned',
        notifyOperator: false,
        dedupeUnread: true,
        title: `${count} member${count === 1 ? '' : 's'} need${count === 1 ? 's' : ''} an outreach decision`,
        body: `Review verified inactivity outreach in At-risk cases to approve stall outreach, send a momentum check-in, or snooze.`,
        data: { link: '/counselor/at-risk', queuedForHitl: count },
      });
      counselorDigestsSent++;
    } catch (err) {
      console.error(`[retention-nudges] counselor digest notification failed for ${counselorUserId}:`, err);
    }
  }

  return {
    success: true,
    scanned,
    sentCheckIn,
    sentComeBack,
    sentStuck,
    queuedForHitl,
    suppressedMakingProgress,
    suppressedSyncUnverified,
    counselorDigestsSent,
    skippedCooldown,
    skippedNoEmail,
    errors,
    skippedPacing,
    skippedFixture,
  };
}

export type CounselorAlertResult = {
  counselorId: string;
  counselorEmail: string;
  counselorName: string;
  sent: boolean;
  memberCount: number;
  error?: string;
};

export type DailyAtRiskAlertRunResult = {
  success: boolean;
  counselorsNotified: number;
  membersFlagged: number;
  /** Critical members with no counselor AND no staff fallback recipient configured. */
  skippedNoCounselor: number;
  /** Critical members with no counselor that were routed to the staff fallback inbox. */
  unassignedRoutedToStaff: number;
  skippedAlreadyNotified: number;
  skippedPacing: number;
  skippedFixture: number;
  results: CounselorAlertResult[];
};

/** Synthetic batch id for the staff fallback inbox (members with no counselor). */
export const STAFF_FALLBACK_COUNSELOR_ID = 'staff-fallback';

/**
 * @param precomputedScores Optional scores already in hand (tests, a manual
 *   run right after scoring). When omitted the persisted `AtRiskAlert` rows
 *   are the source — this helper never re-scores.
 */
export async function runAtRiskCounselorAlerts(
  pacer: BulkEmailCronPacer,
  precomputedScores?: AtRiskScore[],
): Promise<DailyAtRiskAlertRunResult> {
  const scores = precomputedScores ?? (await loadPersistedAtRiskScores(THRESHOLDS.CRITICAL));
  const criticalScores = scores.filter((s) => s.score >= THRESHOLDS.CRITICAL);

  if (criticalScores.length === 0) {
    return {
      success: true,
      counselorsNotified: 0,
      membersFlagged: 0,
      skippedNoCounselor: 0,
      unassignedRoutedToStaff: 0,
      skippedAlreadyNotified: 0,
      skippedPacing: 0,
      skippedFixture: 0,
      results: [],
    };
  }

  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

  // Ensure alerts exist for all critical scores so we can track notifiedCounselorAt
  // Batch: find all existing alerts in one query, then create only missing ones.
  const existingAlerts = await prisma.atRiskAlert.findMany({
    take: CRON_SCOPED_LOOKUP_CAP,
    where: {
      userId: { in: criticalScores.map((s) => s.userId) },
      status: { in: ['open', 'acknowledged'] },
    },
    select: { userId: true },
  });
  const existingUserIds = new Set(existingAlerts.map((a) => a.userId));

  const alertsToCreate = criticalScores
    .filter((s) => !existingUserIds.has(s.userId))
    .map((s) => ({
      userId: s.userId,
      score: s.score,
      factors: s.factors as any,
      status: 'open' as const,
    }));

  if (alertsToCreate.length > 0) {
    try {
      await prisma.atRiskAlert.createMany({ data: alertsToCreate });
    } catch (err) {
      console.error('[at-risk-alerts] Failed to batch-create alerts:', err);
    }
  }

  // Get members with active counselor assignments
  const membersWithCounselors = await prisma.user.findMany({
    take: 500,
    where: {
      id: { in: criticalScores.map((s) => s.userId) },
      deletedAt: null,
    },
    select: {
      id: true,
      fullName: true,
      email: true,
      counselorAssignments: {
        where: {
          active: true,
          counselor: {
            active: true,
            user: { deletedAt: null },
          },
        },
        orderBy: { assignedAt: 'desc' },
        select: {
          counselor: {
            select: {
              id: true,
              user: {
                select: {
                  email: true,
                  fullName: true,
                },
              },
            },
          },
        },
        take: 1,
      },
    },
  });

  const memberById = new Map(membersWithCounselors.map((m) => [m.id, m]));

  // Find all alerts for critical members (freshly created or existing)
  const alerts = await prisma.atRiskAlert.findMany({
    take: CRON_SCOPED_LOOKUP_CAP,
    where: {
      userId: { in: criticalScores.map((s) => s.userId) },
      status: { in: ['open', 'acknowledged'] },
    },
    select: {
      id: true,
      userId: true,
      notifiedCounselorAt: true,
    },
  });

  const alertByUserId = new Map(alerts.map((a) => [a.userId, a]));

  // Group by counselor. Members with no active counselor go to the staff
  // fallback inbox (one batch) so no critical member is silently dropped.
  const staffRecipients = getAtRiskDigestRecipients();
  const counselorBatches = new Map<
    string,
    {
      counselorId: string;
      counselorEmail: string | string[];
      counselorName: string;
      profileUrlFor: (userId: string) => string;
      members: Array<{
        userId: string;
        fullName: string | null;
        email: string | null;
        score: number;
        level: string;
        factors: string[];
        recommendedAction: string;
        alertId: string;
      }>;
    }
  >();

  let skippedNoCounselor = 0;
  let unassignedRoutedToStaff = 0;
  let skippedAlreadyNotified = 0;

  for (const score of criticalScores) {
    const member = memberById.get(score.userId);
    if (!member) continue;

    const alert = alertByUserId.get(score.userId);
    if (alert?.notifiedCounselorAt && alert.notifiedCounselorAt >= twentyFourHoursAgo) {
      skippedAlreadyNotified++;
      continue;
    }

    const counselor = member.counselorAssignments[0]?.counselor;
    let batchKey: string;
    let batch = counselor?.user?.email ? counselorBatches.get(counselor.id) : counselorBatches.get(STAFF_FALLBACK_COUNSELOR_ID);
    if (counselor?.user?.email) {
      batchKey = counselor.id;
      batch = batch || {
        counselorId: counselor.id,
        counselorEmail: counselor.user.email,
        counselorName: counselor.user.fullName ?? 'Counselor',
        profileUrlFor: (userId: string) => `${SITE_URL}/counselor/students/${userId}`,
        members: [],
      };
    } else {
      if (staffRecipients.length === 0) {
        skippedNoCounselor++;
        continue;
      }
      unassignedRoutedToStaff++;
      batchKey = STAFF_FALLBACK_COUNSELOR_ID;
      batch = batch || {
        counselorId: STAFF_FALLBACK_COUNSELOR_ID,
        counselorEmail: staffRecipients,
        counselorName: 'WorkforceAP staff',
        profileUrlFor: (userId: string) => `${SITE_URL}/admin/members/${userId}`,
        members: [],
      };
    }

    batch.members.push({
      userId: score.userId,
      fullName: member.fullName,
      email: member.email,
      score: score.score,
      level: getRiskLevel(score.score),
      factors: score.factors.map((f) => f.description),
      recommendedAction: score.recommendedAction,
      alertId: alert?.id ?? '',
    });

    counselorBatches.set(batchKey, batch);
  }

  const results: CounselorAlertResult[] = [];
  let skippedPacing = 0;
  let skippedFixture = 0;

  for (const batch of counselorBatches.values()) {
    if (batch.members.length === 0) continue;

    const result = await pacer.run(() => sendCounselorAtRiskAlertEmail({
      to: batch.counselorEmail,
      counselorName: batch.counselorName,
      members: batch.members.map((m) => ({
        memberName: m.fullName ?? 'Unknown',
        memberEmail: m.email ?? '(no email)',
        score: m.score,
        level: m.level,
        factors: m.factors,
        recommendedAction: m.recommendedAction,
        profileUrl: batch.profileUrlFor(m.userId),
      })),
      dashboardUrl: `${SITE_URL}/counselor/at-risk`,
    }));
    const counselorEmail = Array.isArray(batch.counselorEmail) ? batch.counselorEmail.join(',') : batch.counselorEmail;

    if ('skipped' in result) {
      if (isRecipientSkipReason(result.error)) skippedFixture++;
      else skippedPacing++;
      results.push({
        counselorId: batch.counselorId,
        counselorEmail,
        counselorName: batch.counselorName,
        sent: false,
        memberCount: batch.members.length,
        error: result.error,
      });
      continue;
    }

    if (result.ok) {
      const alertIds = batch.members.map((m) => m.alertId).filter(Boolean);
      if (alertIds.length > 0) {
        await prisma.atRiskAlert.updateMany({
          where: { id: { in: alertIds } },
          data: { notifiedCounselorAt: new Date() },
        });
      }
    }

    results.push({
      counselorId: batch.counselorId,
      counselorEmail,
      counselorName: batch.counselorName,
      sent: result.ok,
      memberCount: batch.members.length,
      error: result.error,
    });
  }

  return {
    success: true,
    counselorsNotified: results.filter((r) => r.sent).length,
    membersFlagged: results.reduce((sum, r) => sum + r.memberCount, 0),
    skippedNoCounselor,
    unassignedRoutedToStaff,
    skippedAlreadyNotified,
    skippedPacing,
    skippedFixture,
    results,
  };
}
