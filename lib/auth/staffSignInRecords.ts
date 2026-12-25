import type { Prisma } from '@prisma/client';

import { auditLog } from '@/lib/audit';
import { resolveEffectiveRole } from '@/lib/auth/roleAccess';
import {
  STAFF_SIGN_IN_ACTIONS,
  STAFF_SIGN_IN_LOOKBACK_MS,
  evaluateStaffSignInAlerts,
  isAlreadyAlerted,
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
const RECENT_ATTEMPT_LIMIT = 500;
const RECENT_OWN_ATTEMPT_LIMIT = 50;
const RECENT_ALERT_LIMIT = 100;
const MAX_USER_AGENT_CHARS = 300;

export type StaffSignInEvent =
  | { kind: 'password_failed'; reason: 'wrong_password' | 'account_locked' }
  /** The password was right and a second factor is still needed. */
  | { kind: 'password_accepted'; next: 'code' | 'setup' }
  | { kind: 'code_failed' }
  | { kind: 'signed_in'; method: 'password' | 'code' | 'trusted_device' }
  | { kind: 'factor_enrolled' }
  /** Signed in from an emailed link; a second factor is still asked for. */
  | { kind: 'link_used' };

export type StaffSignInSubject = { userId: string } | { email: string };
/** A subject that takes a lookup to find; it runs after the response too. */
type LazySubject = () => Promise<StaffSignInSubject | null>;

type StaffAccount = { id: string; email: string; fullName: string | null; role: string };

const ACTION_BY_KIND: Record<StaffSignInEvent['kind'], string> = {
  password_failed: STAFF_SIGN_IN_ACTIONS.passwordFailed,
  password_accepted: STAFF_SIGN_IN_ACTIONS.passwordAccepted,
  code_failed: STAFF_SIGN_IN_ACTIONS.codeFailed,
  signed_in: STAFF_SIGN_IN_ACTIONS.signedIn,
  factor_enrolled: STAFF_SIGN_IN_ACTIONS.factorEnrolled,
  link_used: STAFF_SIGN_IN_ACTIONS.linkUsed,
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
  // Someone signing in has no organization yet, and sign-in addresses are
  // unique across all of them, so this lookup cannot be tenant-scoped.
  const user = 'userId' in subject
    ? await crossTenantOK(() => tx.user.findUnique({ where: { id: subject.userId }, select: ACCOUNT_SELECT }))
    : pickExactEmailMatch(
        await crossTenantOK(() => tx.user.findMany({
          where: { email: { equals: normalizeEmail(subject.email), mode: 'insensitive' } },
          select: ACCOUNT_SELECT,
          take: EXACT_EMAIL_CANDIDATE_LIMIT,
        })),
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

const ROW_SELECT = { id: true, action: true, targetId: true, createdAt: true, metadata: true } as const;

async function loadAlertRows(tx: Prisma.TransactionClient, since: Date) {
  return tx.auditLog.findMany({
    where: {
      action: { in: [STAFF_SIGN_IN_ACTIONS.alert, STAFF_SIGN_IN_ACTIONS.alertSent] },
      createdAt: { gte: since },
    },
    select: ROW_SELECT,
    orderBy: { createdAt: 'desc' },
    take: RECENT_ALERT_LIMIT,
  });
}

/** Failed attempts and alerts from the last hour. */
async function loadRecentRows(tx: Prisma.TransactionClient, targetId: string, since: Date) {
  const failures = {
    action: { in: [STAFF_SIGN_IN_ACTIONS.passwordFailed, STAFF_SIGN_IN_ACTIONS.codeFailed] },
    createdAt: { gte: since },
  };
  const orderBy = { createdAt: 'desc' } as const;
  const all = await tx.auditLog.findMany({ where: failures, select: ROW_SELECT, orderBy, take: RECENT_ATTEMPT_LIMIT });
  // Read separately so a flood on other accounts cannot push these, or the
  // earlier alerts, out of view.
  const own = await tx.auditLog.findMany({
    where: { ...failures, targetType: 'user', targetId },
    select: ROW_SELECT,
    orderBy,
    take: RECENT_OWN_ATTEMPT_LIMIT,
  });
  return [...all, ...own, ...(await loadAlertRows(tx, since))];
}

function toRows(rows: Awaited<ReturnType<typeof loadAlertRows>>): StaffSignInRow[] {
  const unique = new Map(rows.map((row) => [row.id, row]));
  return [...unique.values()].map((row) => ({
    action: row.action,
    targetId: row.targetId,
    createdAt: row.createdAt,
    ip: metadataText(row.metadata, 'ip'),
    alertKind: metadataText(row.metadata, 'alert'),
  }));
}

function inSystemTransaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return withSystemGuc(() => prisma.$transaction(fn));
}

type Source = { ip: string | null; userAgent: string | null };

/** Write the record. Takes no lock, so a flood of attempts does not queue up. */
async function writeRecord(
  subject: StaffSignInSubject,
  event: StaffSignInEvent,
  source: Source,
): Promise<StaffAccount | null> {
  return inSystemTransaction(async (tx) => {
    const account = await findStaffAccount(tx, subject);
    if (!account) return null;
    const { kind, ...detail } = event;
    // A failed attempt says nothing about who made it, so it has no actor.
    const failed = kind === 'password_failed' || kind === 'code_failed';
    await auditLog({
      actorUserId: failed ? null : account.id,
      actorEmailSnapshot: failed ? null : account.email,
      actorRoleSnapshot: failed ? null : account.role,
      action: ACTION_BY_KIND[kind],
      targetType: 'user',
      targetId: account.id,
      metadata: { ...detail, ip: source.ip, userAgent: source.userAgent },
    }, tx);
    return account;
  });
}

/**
 * Find the alerts this event triggers. The record is already committed, so of
 * several simultaneous attempts at least the last one sees them all.
 */
async function findAlerts(account: StaffAccount, event: StaffSignInEvent, ip: string | null): Promise<StaffSignInAlert[]> {
  if (event.kind === 'password_accepted' || event.kind === 'link_used') return [];
  const now = new Date();
  const since = new Date(now.getTime() - STAFF_SIGN_IN_LOOKBACK_MS);
  const recent = await inSystemTransaction((tx) => loadRecentRows(tx, account.id, since));
  return evaluateStaffSignInAlerts({
    action: ACTION_BY_KIND[event.kind],
    targetUserId: account.id,
    ip,
    recent: toRows(recent),
    now,
  });
}

/**
 * Claim one alert so that only one attempt sends it. The lock is tried, never
 * waited for: whoever holds it is claiming this same alert.
 *
 * Preview runs transactions flattened (lib/db/prisma.ts), where the lock has
 * no effect and a burst may send more than one email.
 */
async function claimAlert(alert: StaffSignInAlert, ip: string | null): Promise<boolean> {
  const lockKey = `staff-sign-in-alert:${alert.kind}:${alert.targetUserId ?? 'several'}`;
  return inSystemTransaction(async (tx) => {
    const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0)) AS locked`;
    if (!lock?.locked) return false;
    const now = new Date();
    const earlier = toRows(await loadAlertRows(tx, new Date(now.getTime() - STAFF_SIGN_IN_LOOKBACK_MS)));
    if (isAlreadyAlerted(alert, earlier, now)) return false;
    await writeAlertRow(STAFF_SIGN_IN_ACTIONS.alert, alert, ip, tx);
    return true;
  });
}

async function writeAlertRow(action: string, alert: StaffSignInAlert, ip: string | null, tx: Prisma.TransactionClient) {
  await auditLog({
    actorUserId: null,
    action,
    targetType: 'user',
    targetId: alert.targetUserId,
    metadata: { alert: alert.kind, count: alert.count, ip },
  }, tx);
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
    }).catch((err: unknown) => {
      // Must not hide that the email went out, or it would be sent again.
      captureApiError(err, { route: 'lib/auth/staffSignInRecords', extra: { alert: alert.kind } });
    }),
  ]);
  if (email.ok || email.skipped) {
    await inSystemTransaction((tx) => writeAlertRow(STAFF_SIGN_IN_ACTIONS.alertSent, alert, ip, tx));
  } else {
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
export function recordStaffSignIn(
  subject: StaffSignInSubject | LazySubject,
  event: StaffSignInEvent,
  request: Request,
): void {
  // Read from the request now; it may be gone once the response is out.
  const address = getClientIpFromRequest(request);
  const ip = address && address !== 'unknown' ? address : null;
  const userAgent = request.headers.get('user-agent')?.slice(0, MAX_USER_AGENT_CHARS) ?? null;

  runAfterResponse(`staff-sign-in:${event.kind}`, async () => {
    try {
      const who = typeof subject === 'function' ? await subject() : subject;
      const account = who ? await writeRecord(who, event, { ip, userAgent }) : null;
      if (!account) return;
      for (const alert of await findAlerts(account, event, ip)) {
        if (await claimAlert(alert, ip)) await sendAlert(alert, account, ip);
      }
    } catch (err) {
      captureApiError(err, { route: 'lib/auth/staffSignInRecords', extra: { kind: event.kind } });
    }
  });
}
