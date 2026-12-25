import { prisma } from '@/lib/db/prisma';
import { createNotification } from '@/lib/notifications/create';
import { persistEvent } from '@/lib/events/track';
import { crossTenantOK } from '@/lib/tenant/withTenantScope';
import { captureApiError } from '@/lib/observability/captureApiError';
import { WAP_STAFF_COUNSELOR_AFFILIATION } from '@/lib/counselor/autoAssign';

const HOUR_MS = 60 * 60 * 1000;
const COOLDOWN_MS = 24 * HOUR_MS;
const HOURS_24_MS = 24 * HOUR_MS;
const HOURS_48_MS = 48 * HOUR_MS;
const HOURS_72_MS = 72 * HOUR_MS;

export type SlaTier = '24h' | '48h' | '72h';

export type BreachedThreadRow = {
  thread_id: string;
  member_id: string;
  organization_id: string;
  member_name: string | null;
  member_email: string;
  member_last_msg_at: Date;
  counselor_user_id: string | null;
};

export type MessageSlaEscalationResult = {
  ok: boolean;
  scannedBreached: number;
  escalated24h: number;
  escalated48h: number;
  escalated72h: number;
  skippedCooldown: number;
  notificationsSent: number;
  errors: number;
};

export function classifySlaTier(ageMs: number): SlaTier | null {
  if (ageMs >= HOURS_72_MS) return '72h';
  if (ageMs >= HOURS_48_MS) return '48h';
  if (ageMs >= HOURS_24_MS) return '24h';
  return null;
}

/**
 * Escalate unanswered member messages across 24h / 48h / 72h tiers.
 *
 *  - >= 24h: remind assigned active counselor (or active same-org WAP staff
 *    counselors if unassigned).
 *  - >= 48h: notify counselor AND org admins.
 *  - >= 72h: urgent digest to org admins AND super admins.
 *
 * Deduplication:
 *  - 24h cooldown per (member, tier) via `MemberEvent` (`message_sla_escalated`).
 *  - Sends at most ONE batched digest `Notification` per recipient per run
 *    (`dedupeUnread: true`, zero per-thread notification spam).
 */
export async function runMessageSlaEscalation(
  now: Date = new Date(),
): Promise<MessageSlaEscalationResult> {
  const threshold24h = new Date(now.getTime() - HOURS_24_MS);
  const cooldownCutoff = new Date(now.getTime() - COOLDOWN_MS);

  const breached = await crossTenantOK(() =>
    prisma.$queryRaw<BreachedThreadRow[]>`
      WITH latest_member_message AS (
        SELECT DISTINCT ON (m.thread_id)
          m.thread_id,
          t.member_id,
          m.created_at AS member_last_msg_at
        FROM messages m
        JOIN message_threads t ON m.thread_id = t.id
        WHERE t.kind = 'member'
          AND t.member_id IS NOT NULL
          AND m.author_id = t.member_id
        ORDER BY m.thread_id, m.created_at DESC, m.id DESC
      )
      SELECT
        lmm.thread_id,
        lmm.member_id,
        u.organization_id,
        u.full_name AS member_name,
        u.email AS member_email,
        lmm.member_last_msg_at,
        (
          SELECT c.user_id
          FROM counselor_assignments ca
          JOIN counselors c ON c.id = ca.counselor_id AND c.active = true
          JOIN users cu ON cu.id = c.user_id AND cu.deleted_at IS NULL AND cu.organization_id = u.organization_id
          WHERE ca.member_id = u.id AND ca.active = true
          ORDER BY ca.assigned_at DESC
          LIMIT 1
        ) AS counselor_user_id
      FROM latest_member_message lmm
      JOIN users u ON u.id = lmm.member_id AND u.deleted_at IS NULL
      WHERE lmm.member_last_msg_at <= ${threshold24h}
        AND NOT EXISTS (
          SELECT 1
          FROM messages m2
          WHERE m2.thread_id = lmm.thread_id
            AND m2.author_id <> lmm.member_id
            AND m2.created_at > lmm.member_last_msg_at
        )
      ORDER BY lmm.member_last_msg_at ASC
      LIMIT 500
    `,
  );

  if (breached.length === 0) {
    return {
      ok: true,
      scannedBreached: 0,
      escalated24h: 0,
      escalated48h: 0,
      escalated72h: 0,
      skippedCooldown: 0,
      notificationsSent: 0,
      errors: 0,
    };
  }

  const threadIds = breached.map((row) => row.thread_id);
  const recentEscalations = await prisma.memberEvent.findMany({
    where: {
      eventName: 'message_sla_escalated',
      entityType: 'message_thread',
      entityId: { in: threadIds },
      createdAt: { gte: cooldownCutoff },
    },
    select: { entityId: true, metadata: true },
    take: 2000,
  });

  const cooledKeys = new Set<string>();
  for (const ev of recentEscalations) {
    if (!ev.entityId) continue;
    const meta =
      ev.metadata && typeof ev.metadata === 'object' && !Array.isArray(ev.metadata)
        ? (ev.metadata as Record<string, unknown>)
        : {};
    const tier = typeof meta.tier === 'string' ? meta.tier : '24h';
    cooledKeys.add(`${ev.entityId}:${tier}`);
  }

  const orgIds = Array.from(new Set(breached.map((r) => r.organization_id)));

  const [wapCounselors, orgAdmins, superAdmins] = await Promise.all([
    crossTenantOK(() =>
      prisma.counselor.findMany({
        where: {
          active: true,
          affiliation: WAP_STAFF_COUNSELOR_AFFILIATION,
          user: { organizationId: { in: orgIds }, deletedAt: null },
        },
        select: { userId: true, user: { select: { organizationId: true } } },
        take: 100,
      }),
    ),
    crossTenantOK(() =>
      prisma.user.findMany({
        where: {
          organizationId: { in: orgIds },
          deletedAt: null,
          OR: [
            { profile: { role: 'admin' } },
            { userRoles: { some: { role: { name: 'admin' } } } },
          ],
        },
        select: { id: true, organizationId: true },
        take: 200,
      }),
    ),
    crossTenantOK(() =>
      prisma.user.findMany({
        where: {
          deletedAt: null,
          OR: [
            { profile: { role: 'super_admin' } },
            { userRoles: { some: { role: { name: 'super_admin' } } } },
          ],
        },
        select: { id: true },
        take: 50,
      }),
    ),
  ]);

  const counselorsByOrg = new Map<string, string[]>();
  for (const c of wapCounselors) {
    const list = counselorsByOrg.get(c.user.organizationId) ?? [];
    list.push(c.userId);
    counselorsByOrg.set(c.user.organizationId, list);
  }
  const adminsByOrg = new Map<string, string[]>();
  for (const a of orgAdmins) {
    const list = adminsByOrg.get(a.organizationId) ?? [];
    list.push(a.id);
    adminsByOrg.set(a.organizationId, list);
  }
  const superAdminIds = Array.from(new Set(superAdmins.map((s) => s.id)));

  type Bucket = { total: number; t24: number; t48: number; t72: number; link: string };
  const digests = new Map<string, Bucket>();
  const bumpRecipient = (userId: string, tier: SlaTier, link: string) => {
    const existing = digests.get(userId) ?? { total: 0, t24: 0, t48: 0, t72: 0, link };
    existing.total += 1;
    if (tier === '24h') existing.t24 += 1;
    else if (tier === '48h') existing.t48 += 1;
    else existing.t72 += 1;
    if (link === '/admin/messages') existing.link = '/admin/messages';
    digests.set(userId, existing);
  };

  let escalated24h = 0;
  let escalated48h = 0;
  let escalated72h = 0;
  let skippedCooldown = 0;
  let errors = 0;

  for (const row of breached) {
    const tier = classifySlaTier(now.getTime() - new Date(row.member_last_msg_at).getTime());
    if (!tier) continue;
    if (cooledKeys.has(`${row.thread_id}:${tier}`)) {
      skippedCooldown += 1;
      continue;
    }

    const recipients = new Set<string>();
    const counselorTargets = row.counselor_user_id
      ? [row.counselor_user_id]
      : counselorsByOrg.get(row.organization_id) ?? [];

    for (const id of counselorTargets) {
      bumpRecipient(id, tier, '/counselor/messages');
      recipients.add(id);
    }

    if (tier === '48h' || tier === '72h') {
      for (const id of adminsByOrg.get(row.organization_id) ?? []) {
        if (recipients.has(id)) continue;
        bumpRecipient(id, tier, '/admin/messages');
        recipients.add(id);
      }
    }

    if (tier === '72h') {
      for (const id of superAdminIds) {
        if (recipients.has(id)) continue;
        bumpRecipient(id, tier, '/admin/messages');
        recipients.add(id);
      }
    }

    if (recipients.size === 0) continue;

    if (tier === '24h') escalated24h += 1;
    else if (tier === '48h') escalated48h += 1;
    else escalated72h += 1;

    try {
      await persistEvent(
        {
          userId: row.member_id,
          eventName: 'message_sla_escalated',
          entityType: 'message_thread',
          entityId: row.thread_id,
          metadata: {
            tier,
            unassigned: !row.counselor_user_id,
            recipientCount: recipients.size,
            memberLastMessageAt: new Date(row.member_last_msg_at).toISOString(),
          },
        },
        prisma,
      );
    } catch (err) {
      errors += 1;
      captureApiError(err, { route: 'cron/message-sla-escalation', extra: { threadId: row.thread_id } });
    }
  }

  let notificationsSent = 0;
  for (const [userId, bucket] of digests) {
    try {
      const parts: string[] = [];
      if (bucket.t72 > 0) parts.push(`${bucket.t72} overdue 72h+`);
      if (bucket.t48 > 0) parts.push(`${bucket.t48} overdue 48h+`);
      if (bucket.t24 > 0) parts.push(`${bucket.t24} overdue 24h+`);
      await createNotification({
        userId,
        type: 'message',
        notifyOperator: false,
        dedupeUnread: true,
        title: `${bucket.total} member message${bucket.total === 1 ? '' : 's'} awaiting reply`,
        body: `SLA escalation: ${parts.join(', ')}. Open your inbox to respond.`,
        data: { link: bucket.link, total: bucket.total, t24: bucket.t24, t48: bucket.t48, t72: bucket.t72 },
      });
      notificationsSent += 1;
    } catch (err) {
      errors += 1;
      captureApiError(err, { route: 'cron/message-sla-escalation/notify', extra: { userId } });
    }
  }

  return {
    ok: errors === 0,
    scannedBreached: breached.length,
    escalated24h,
    escalated48h,
    escalated72h,
    skippedCooldown,
    notificationsSent,
    errors,
  };
}
