import type { Prisma } from '@prisma/client';

import { auditLog } from '@/lib/audit';
import { resolveEffectiveRole } from '@/lib/auth/roleAccess';
import {
  STAFF_SIGN_IN_ACTIONS,
  STAFF_SIGN_IN_LOOKBACK_MS,
  evaluateStaffSignInAlerts,
  type StaffSignInAlert,
  type StaffSignInRow,
} from '@/lib/auth/staffSignInAlerts';
import { EXACT_EMAIL_CANDIDATE_LIMIT, normalizeEmail, pickExactEmailMatch } from '@/lib/db/exactEmailMatch';
import { prisma } from '@/lib/db/prisma';
import { withSystemGuc } from '@/lib/db/withRequestGuc';
import { getClientIpFromRequest } from '@/lib/http/clientIp';
import { captureApiError } from '@/lib/observability/captureApiError';
import { runAfterResponse } from '@/lib/observability/runAfterResponse';
import { crossTenantOK } from '@/lib/tenant/withTenantScope';

/**
 * Sign-in activity for staff accounts, kept in `audit_logs`, with an alert to
 * the admin inbox when it looks wrong. Member sign-ins are not recorded here.
 *
 * Everything runs after the response has been sent. That keeps sign-in fast,
 * and it means the response takes the same time whether or not the address
 * belongs to a member of staff.
 */

const STAFF_ROLES: ReadonlySet<string> = new Set(['super_admin', 'admin', 'case_manager', 'counselor']);
const LOCK_KEY = 'staff-sign-in-records';
const RECENT_ATTEMPT_LIMIT = 500;
const RECENT_ALERT_LIMIT = 100;
const MAX_USER_AGENT_CHARS = 300;

export type StaffSignInEvent =
  | { kind: 'password_failed'; reason: 'wrong_password' | 'account_locked' }
  /** The password was right and a second factor is still needed. */
  | { kind: 'password_accepted'; next: 'code' | 'setup' }
  | { kind: 'code_failed' }
  | { kind: 'signed_in'; method: 'password' | 'code' | 'trusted_device' }
  | { kind: 'factor_enrolled' };

export type StaffSignInSubject = { userId: string } | { email: string };

type StaffAccount = { id: string; email: string; fullName: string | null; role: string };

const ACTION_BY_KIND: Record<StaffSignInEvent['kind'], string> = {
  password_failed: STAFF_SIGN_IN_ACTIONS.passwordFailed,
  password_accepted: STAFF_SIGN_IN_ACTIONS.passwordAccepted,
  code_failed: STAFF_SIGN_IN_ACTIONS.codeFailed,
  signed_in: STAFF_SIGN_IN_ACTIONS.signedIn,
  factor_enrolled: STAFF_SIGN_IN_ACTIONS.factorEnrolled,
};

const ACCOUNT_SELECT = {
  id: true,
  email: true,
  fullName: true,
  profile: { select: { role: true } },
  userRoles: { select: { role: { select: { name: true } } }, take: 10 },
} satisfies Prisma.UserSelect;

async function findStaffAccount(
  tx: Prisma.TransactionClient,
  subject: StaffSignInSubject,
): Promise<StaffAccount | null> {
  const user = 'userId' in subject
    ? await tx.user.findUnique({ where: { id: subject.userId }, select: ACCOUNT_SELECT })
    : pickExactEmailMatch(
        await tx.user.findMany({
          where: { email: { equals: normalizeEmail(subject.email), mode: 'insensitive' } },
          select: ACCOUNT_SELECT,
          take: EXACT_EMAIL_CANDIDATE_LIMIT,
        }),
        subject.email,
      );
  if (!user) return null;

  // Not passing deletedAt on purpose: attempts on a locked staff account are
  // exactly the ones worth keeping.
  const { role } = resolveEffectiveRole({
    deletedAt: null,
    profileRole: user.profile?.role,
    userRoleNames: user.userRoles.map((row) => row.role.name),
  });
  return STAFF_ROLES.has(role) ? { id: user.id, email: user.email, fullName: user.fullName, role } : null;
}

function metadataText(metadata: Prisma.JsonValue | null, key: string): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const value = metadata[key];
  return typeof value === 'string' ? value : null;
}

async function loadRecentRows(tx: Prisma.TransactionClient, since: Date): Promise<StaffSignInRow[]> {
  const select = { action: true, targetId: true, createdAt: true, metadata: true } as const;
  const attempts = await tx.auditLog.findMany({
    where: {
      action: { in: [STAFF_SIGN_IN_ACTIONS.passwordFailed, STAFF_SIGN_IN_ACTIONS.codeFailed] },
      createdAt: { gte: since },
    },
    select,
    orderBy: { createdAt: 'desc' },
    take: RECENT_ATTEMPT_LIMIT,
  });
  // Read separately so a flood of attempts cannot push earlier alerts out.
  const alerts = await tx.auditLog.findMany({
    where: { action: STAFF_SIGN_IN_ACTIONS.alert, createdAt: { gte: since } },
    select,
    orderBy: { createdAt: 'desc' },
    take: RECENT_ALERT_LIMIT,
  });
  return [...attempts, ...alerts].map((row) => ({
    action: row.action,
    targetId: row.targetId,
    createdAt: row.createdAt,
    ip: metadataText(row.metadata, 'ip'),
    alertKind: metadataText(row.metadata, 'alert'),
  }));
}

/** Write the record and claim any alert it triggers, in one transaction. */
async function writeStaffSignIn(
  subject: StaffSignInSubject,
  event: StaffSignInEvent,
  source: { ip: string | null; userAgent: string | null },
): Promise<{ account: StaffAccount; alerts: StaffSignInAlert[] } | null> {
  return crossTenantOK(() => withSystemGuc(() => prisma.$transaction(async (tx) => {
    const account = await findStaffAccount(tx, subject);
    if (!account) return null;

    // One at a time, so simultaneous attempts are counted together and only
    // one of them claims the alert. Released when the transaction ends.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LOCK_KEY}, 0))`;

    const { kind, ...detail } = event;
    const action = ACTION_BY_KIND[kind];
    // A failed attempt says nothing about who made it, so it has no actor.
    const failed = kind === 'password_failed' || kind === 'code_failed';
    await auditLog({
      actorUserId: failed ? null : account.id,
      actorEmailSnapshot: failed ? null : account.email,
      actorRoleSnapshot: failed ? null : account.role,
      action,
      targetType: 'user',
      targetId: account.id,
      metadata: { ...detail, ip: source.ip, userAgent: source.userAgent },
    }, tx);

    if (kind === 'password_accepted') return { account, alerts: [] };

    const now = new Date();
    const alerts = evaluateStaffSignInAlerts({
      action,
      targetUserId: account.id,
      ip: source.ip,
      recent: await loadRecentRows(tx, new Date(now.getTime() - STAFF_SIGN_IN_LOOKBACK_MS)),
      now,
    });
    for (const alert of alerts) {
      await auditLog({
        actorUserId: null,
        action: STAFF_SIGN_IN_ACTIONS.alert,
        targetType: 'user',
        targetId: alert.targetUserId,
        metadata: { alert: alert.kind, count: alert.count, ip: source.ip },
      }, tx);
    }
    return { account, alerts };
  })));
}

async function sendAlert(alert: StaffSignInAlert, account: StaffAccount, ip: string | null): Promise<void> {
  // Loaded on demand: the sign-in routes should not carry the email templates.
  const [{ sendStaffSignInAlertEmail }, { notifyDiscord }] = await Promise.all([
    import('@/lib/email'),
    import('@/lib/notify/discord'),
  ]);
  const about = alert.targetUserId ? { name: account.fullName, email: account.email } : null;
  const [email] = await Promise.all([
    sendStaffSignInAlertEmail({ kind: alert.kind, count: alert.count, account: about, ip }),
    // No name, email or address here: the channel only says to go and look.
    notifyDiscord({
      title: 'Staff sign-in alert',
      body: 'Unusual sign-in activity on a staff account. Details are in the admin alert email.',
      category: 'security',
      level: 'warn',
    }),
  ]);
  if (!email.ok && !email.skipped) {
    captureApiError(new Error(`Staff sign-in alert email not sent: ${email.error ?? 'unknown'}`), {
      route: 'lib/auth/staffSignInRecords',
      extra: { alert: alert.kind },
    });
  }
}

/**
 * Record one step of a staff sign-in. Safe to call for any account: an
 * address or user that is not staff writes nothing. Never throws and never
 * delays the response.
 */
export function recordStaffSignIn(subject: StaffSignInSubject, event: StaffSignInEvent, request: Request): void {
  // Read from the request now; it may be gone once the response is out.
  const address = getClientIpFromRequest(request);
  const ip = address && address !== 'unknown' ? address : null;
  const userAgent = request.headers.get('user-agent')?.slice(0, MAX_USER_AGENT_CHARS) ?? null;

  runAfterResponse(`staff-sign-in:${event.kind}`, async () => {
    try {
      const result = await writeStaffSignIn(subject, event, { ip, userAgent });
      if (!result) return;
      for (const alert of result.alerts) await sendAlert(alert, result.account, ip);
    } catch (err) {
      captureApiError(err, { route: 'lib/auth/staffSignInRecords', extra: { kind: event.kind } });
    }
  });
}
