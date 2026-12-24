import { describe, expect, it } from 'vitest';

import {
  STAFF_SIGN_IN_ACTIONS as A,
  evaluateStaffSignInAlerts,
  type StaffSignInRow,
} from '@/lib/auth/staffSignInAlerts';

const NOW = new Date('2026-12-24T18:00:00.000Z');

function row(action: string, targetId: string | null, minutesAgo: number, extra: Partial<StaffSignInRow> = {}): StaffSignInRow {
  return { action, targetId, createdAt: new Date(NOW.getTime() - minutesAgo * 60_000), ip: '203.0.113.9', alertKind: null, ...extra };
}

function times(n: number, make: (i: number) => StaffSignInRow): StaffSignInRow[] {
  return Array.from({ length: n }, (_, i) => make(i));
}

function evaluate(action: string, recent: StaffSignInRow[], targetUserId = 'staff-1', ip: string | null = '203.0.113.9') {
  return evaluateStaffSignInAlerts({ action, targetUserId, ip, recent, now: NOW });
}

describe('evaluateStaffSignInAlerts', () => {
  it('stays quiet for a few mistyped passwords and alerts on the fifth in 15 minutes', () => {
    expect(evaluate(A.passwordFailed, times(4, (i) => row(A.passwordFailed, 'staff-1', i)))).toEqual([]);
    expect(evaluate(A.passwordFailed, times(5, (i) => row(A.passwordFailed, 'staff-1', i)))).toEqual([
      { kind: 'repeated_password_failures', targetUserId: 'staff-1', count: 5 },
    ]);
  });

  it('does not add up failures that are more than 15 minutes apart', () => {
    const recent = [...times(4, (i) => row(A.passwordFailed, 'staff-1', 20 + i)), row(A.passwordFailed, 'staff-1', 0)];
    expect(evaluate(A.passwordFailed, recent)).toEqual([]);
  });

  it('alerts sooner on wrong codes, because the password was already right', () => {
    expect(evaluate(A.codeFailed, times(2, (i) => row(A.codeFailed, 'staff-1', i)))).toEqual([]);
    expect(evaluate(A.codeFailed, times(3, (i) => row(A.codeFailed, 'staff-1', i)))).toEqual([
      { kind: 'repeated_code_failures', targetUserId: 'staff-1', count: 3 },
    ]);
  });

  it('alerts when one address tries three staff accounts', () => {
    const recent = times(3, (i) => row(A.passwordFailed, `staff-${i + 1}`, i));
    expect(evaluate(A.passwordFailed, recent)).toEqual([{ kind: 'several_accounts', targetUserId: null, count: 3 }]);
  });

  it('alerts when five staff accounts are tried from different addresses in an hour', () => {
    const spread = (n: number) => times(n, (i) => row(A.passwordFailed, `staff-${i + 1}`, i * 10, { ip: `203.0.113.${i}` }));
    expect(evaluate(A.passwordFailed, spread(4), 'staff-1', '203.0.113.0')).toEqual([]);
    expect(evaluate(A.passwordFailed, spread(5), 'staff-1', '203.0.113.0')).toEqual([
      { kind: 'several_accounts', targetUserId: null, count: 5 },
    ]);
  });

  it('does not treat attempts with no known address as coming from the same place', () => {
    const recent = times(3, (i) => row(A.passwordFailed, `staff-${i + 1}`, i, { ip: null }));
    expect(evaluate(A.passwordFailed, recent, 'staff-1', null)).toEqual([]);
  });

  it('alerts when an account gets in after repeated failures, but not after one typo', () => {
    expect(evaluate(A.signedIn, [row(A.passwordFailed, 'staff-1', 1)])).toEqual([]);
    expect(evaluate(A.signedIn, times(5, (i) => row(A.passwordFailed, 'staff-1', 30 + i)))).toEqual([
      { kind: 'signed_in_after_failures', targetUserId: 'staff-1', count: 5 },
    ]);
    expect(evaluate(A.signedIn, times(5, (i) => row(A.passwordFailed, 'someone-else', i)))).toEqual([]);
  });

  it('always alerts on a new second factor', () => {
    expect(evaluate(A.factorEnrolled, [])).toEqual([{ kind: 'factor_enrolled', targetUserId: 'staff-1', count: 1 }]);
  });

  it('sends one alert of a kind per account an hour, without hiding other kinds or accounts', () => {
    const failures = times(6, (i) => row(A.passwordFailed, 'staff-1', i));
    const alerted = (minutesAgo: number, targetId: string | null, alertKind: string) => row(A.alertSent, targetId, minutesAgo, { alertKind });

    expect(evaluate(A.passwordFailed, [...failures, alerted(10, 'staff-1', 'repeated_password_failures')])).toEqual([]);
    expect(evaluate(A.passwordFailed, [...failures, alerted(61, 'staff-1', 'repeated_password_failures')])).toHaveLength(1);
    expect(evaluate(A.passwordFailed, [...failures, alerted(10, 'staff-2', 'repeated_password_failures')])).toHaveLength(1);
    expect(evaluate(A.signedIn, [...failures, alerted(10, 'staff-1', 'repeated_password_failures')])).toEqual([
      { kind: 'signed_in_after_failures', targetUserId: 'staff-1', count: 6 },
    ]);
  });

  it('tries again when an alert was started but its email never went out', () => {
    const failures = times(6, (i) => row(A.passwordFailed, 'staff-1', i));
    const started = (minutesAgo: number) => row(A.alert, 'staff-1', minutesAgo, { alertKind: 'repeated_password_failures' });
    expect(evaluate(A.passwordFailed, [...failures, started(1)])).toEqual([]);
    expect(evaluate(A.passwordFailed, [...failures, started(3)])).toHaveLength(1);
  });
});
