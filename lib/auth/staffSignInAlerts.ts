/**
 * Which staff sign-in activity is worth interrupting someone for.
 *
 * Pure rules over rows already written to `audit_logs`; reading, writing and
 * sending live in `staffSignInRecords.ts`.
 */

export const STAFF_SIGN_IN_ACTIONS = {
  passwordFailed: 'staff_sign_in_failed',
  passwordAccepted: 'staff_sign_in_password_accepted',
  codeFailed: 'staff_sign_in_code_failed',
  signedIn: 'staff_sign_in_succeeded',
  factorEnrolled: 'staff_second_factor_enrolled',
  alert: 'staff_sign_in_alert',
} as const;

export type StaffSignInAlertKind =
  | 'repeated_password_failures'
  | 'repeated_code_failures'
  | 'several_accounts'
  | 'signed_in_after_failures'
  | 'factor_enrolled';

export type StaffSignInAlert = {
  kind: StaffSignInAlertKind;
  /** The account the alert is about; null when it covers several accounts. */
  targetUserId: string | null;
  /** Failures (or, for `several_accounts`, accounts) that triggered it. */
  count: number;
};

/** One failed attempt or earlier alert, as stored in `audit_logs`. */
export type StaffSignInRow = {
  action: string;
  targetId: string | null;
  createdAt: Date;
  ip: string | null;
  /** Set on alert rows only. */
  alertKind: string | null;
};

const MINUTE_MS = 60_000;

/** How far back the rules look, and how long one alert silences its repeats. */
export const STAFF_SIGN_IN_LOOKBACK_MS = 60 * MINUTE_MS;
const BURST_WINDOW_MS = 15 * MINUTE_MS;

const PASSWORD_FAILURE_THRESHOLD = 5;
/** Lower than for passwords: getting this far means the password was right. */
const CODE_FAILURE_THRESHOLD = 3;
const ACCOUNTS_FROM_ONE_ADDRESS_THRESHOLD = 3;
const ACCOUNTS_OVERALL_THRESHOLD = 5;

function within(row: StaffSignInRow, now: Date, windowMs: number): boolean {
  return now.getTime() - row.createdAt.getTime() <= windowMs;
}

function distinctTargets(rows: readonly StaffSignInRow[]): number {
  return new Set(rows.map((row) => row.targetId).filter(Boolean)).size;
}

/**
 * Decide what to alert on after one event has been recorded. `recent` must
 * already contain that event's own row.
 */
export function evaluateStaffSignInAlerts(input: {
  action: string;
  targetUserId: string;
  ip: string | null;
  recent: readonly StaffSignInRow[];
  now: Date;
}): StaffSignInAlert[] {
  const { action, targetUserId, ip, now } = input;
  const recent = input.recent.filter((row) => within(row, now, STAFF_SIGN_IN_LOOKBACK_MS));
  const passwordFailures = recent.filter((row) => row.action === STAFF_SIGN_IN_ACTIONS.passwordFailed);
  const codeFailures = recent.filter((row) => row.action === STAFF_SIGN_IN_ACTIONS.codeFailed);
  const forTarget = (rows: readonly StaffSignInRow[]) => rows.filter((row) => row.targetId === targetUserId);

  const alerts: StaffSignInAlert[] = [];

  if (action === STAFF_SIGN_IN_ACTIONS.factorEnrolled) {
    alerts.push({ kind: 'factor_enrolled', targetUserId, count: 1 });
  }

  if (action === STAFF_SIGN_IN_ACTIONS.passwordFailed) {
    const own = forTarget(passwordFailures).filter((row) => within(row, now, BURST_WINDOW_MS));
    if (own.length >= PASSWORD_FAILURE_THRESHOLD) {
      alerts.push({ kind: 'repeated_password_failures', targetUserId, count: own.length });
    }

    const fromSameAddress = ip
      ? distinctTargets(passwordFailures.filter((row) => row.ip === ip && within(row, now, BURST_WINDOW_MS)))
      : 0;
    const overall = distinctTargets(passwordFailures);
    if (fromSameAddress >= ACCOUNTS_FROM_ONE_ADDRESS_THRESHOLD || overall >= ACCOUNTS_OVERALL_THRESHOLD) {
      alerts.push({ kind: 'several_accounts', targetUserId: null, count: Math.max(fromSameAddress, overall) });
    }
  }

  if (action === STAFF_SIGN_IN_ACTIONS.codeFailed) {
    const own = forTarget(codeFailures).filter((row) => within(row, now, BURST_WINDOW_MS));
    if (own.length >= CODE_FAILURE_THRESHOLD) {
      alerts.push({ kind: 'repeated_code_failures', targetUserId, count: own.length });
    }
  }

  if (action === STAFF_SIGN_IN_ACTIONS.signedIn) {
    const passwords = forTarget(passwordFailures).length;
    const codes = forTarget(codeFailures).length;
    if (passwords >= PASSWORD_FAILURE_THRESHOLD || codes >= CODE_FAILURE_THRESHOLD) {
      alerts.push({ kind: 'signed_in_after_failures', targetUserId, count: passwords + codes });
    }
  }

  // One alert of a kind per account (or per spread of accounts) an hour.
  return alerts.filter(
    (alert) =>
      !recent.some(
        (row) =>
          row.action === STAFF_SIGN_IN_ACTIONS.alert &&
          row.alertKind === alert.kind &&
          row.targetId === alert.targetUserId,
      ),
  );
}
