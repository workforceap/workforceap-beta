import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  pending: [] as Array<() => Promise<void>>,
  rows: [] as Array<Record<string, any>>,
  statements: [] as string[],
  locked: true,
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  after: (task: () => Promise<void>) => { state.pending.push(task); },
}));

vi.mock('@/lib/db/prisma', () => {
  const tx = {
    user: { findUnique: vi.fn(), findMany: vi.fn() },
    auditLog: {
      create: vi.fn(async ({ data }: any) => {
        state.statements.push(`create:${data.action}`);
        state.rows.push({ ...data, id: `row-${state.rows.length}`, createdAt: new Date() });
      }),
      findMany: vi.fn(async ({ where }: any) => {
        return state.rows.filter((r) =>
          where.action.in.includes(r.action) && r.createdAt >= where.createdAt.gte && (!where.targetId || r.targetId === where.targetId));
      }),
    },
    $queryRaw: vi.fn(async (sql: TemplateStringsArray, key: string) => {
      state.statements.push(`${sql.join('?').trim()} ${key}`);
      return [{ locked: state.locked }];
    }),
  };
  return { prisma: { ...tx, $transaction: vi.fn(async (fn: any) => fn(tx)) } };
});

vi.mock('@/lib/email', () => ({ sendStaffSignInAlertEmail: vi.fn(async () => ({ ok: true })) }));
vi.mock('@/lib/notify/discord', () => ({ notifyDiscord: vi.fn(async () => {}) }));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: vi.fn(), captureApiResponseError: vi.fn() }));

import { recordStaffSignIn } from '@/lib/auth/staffSignInRecords';
import { prisma } from '@/lib/db/prisma';
import { sendStaffSignInAlertEmail } from '@/lib/email';
import { notifyDiscord } from '@/lib/notify/discord';
import { captureApiError } from '@/lib/observability/captureApiError';

function account(overrides: Record<string, unknown> = {}) {
  return {
    id: 'staff-1',
    email: 'casey@example.org',
    fullName: 'Casey Example',
    profile: { role: 'counselor' },
    userRoles: [{ role: { name: 'member' } }],
    ...overrides,
  };
}

const request = new Request('https://www.workforceap.org/api/auth/login', {
  method: 'POST',
  headers: { 'x-vercel-forwarded-for': '203.0.113.9', 'user-agent': 'TestBrowser/1.0' },
});

async function flush() {
  const tasks = state.pending.splice(0);
  for (const task of tasks) await task();
}

beforeEach(() => {
  state.pending.length = 0;
  state.rows.length = 0;
  state.statements.length = 0;
  state.locked = true;
  vi.clearAllMocks();
  vi.mocked(sendStaffSignInAlertEmail).mockResolvedValue({ ok: true });
  vi.mocked(prisma.user.findMany).mockResolvedValue([account()] as any);
  vi.mocked(prisma.user.findUnique).mockResolvedValue(account() as any);
});

describe('recordStaffSignIn', () => {
  it('does nothing until the response has been sent', async () => {
    recordStaffSignIn({ email: 'casey@example.org' }, { kind: 'password_failed', reason: 'wrong_password' }, request);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    await flush();
    expect(state.rows).toHaveLength(1);
  });

  it('records a failed attempt against the account without naming an actor', async () => {
    recordStaffSignIn({ email: ' Casey@Example.org ' }, { kind: 'password_failed', reason: 'wrong_password' }, request);
    await flush();
    expect(state.rows[0]).toMatchObject({
      action: 'staff_sign_in_failed',
      actorUserId: null,
      actorEmailSnapshot: null,
      targetType: 'user',
      targetId: 'staff-1',
      metadata: { reason: 'wrong_password', ip: '203.0.113.9', userAgent: 'TestBrowser/1.0' },
    });
    // An ordinary attempt takes no lock, so a flood of them cannot queue up.
    expect(state.statements).toEqual(['create:staff_sign_in_failed']);
  });

  it('records a sign-in as the person, with how they got in', async () => {
    recordStaffSignIn({ userId: 'staff-1' }, { kind: 'signed_in', method: 'trusted_device' }, request);
    await flush();
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({
      action: 'staff_sign_in_succeeded',
      actorUserId: 'staff-1',
      actorEmailSnapshot: 'casey@example.org',
      actorRoleSnapshot: 'counselor',
      metadata: { method: 'trusted_device', ip: '203.0.113.9' },
    });
  });

  it('writes nothing for members and unknown addresses', async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([account({ profile: { role: 'member' } })] as any);
    recordStaffSignIn({ email: 'casey@example.org' }, { kind: 'password_failed', reason: 'wrong_password' }, request);
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([]);
    recordStaffSignIn({ email: 'nobody@example.org' }, { kind: 'password_failed', reason: 'wrong_password' }, request);
    await flush();
    expect(state.rows).toEqual([]);
    expect(state.statements).toEqual([]);
  });

  it('ignores a look-alike address that only matched as a pattern', async () => {
    recordStaffSignIn({ email: 'c_sey@example.org' }, { kind: 'password_failed', reason: 'wrong_password' }, request);
    await flush();
    expect(state.rows).toEqual([]);
  });

  it('recognises staff whose role is only in user_roles', async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      account({ profile: { role: 'member' }, userRoles: [{ role: { name: 'admin' } }] }),
    ] as any);
    recordStaffSignIn({ email: 'casey@example.org' }, { kind: 'password_failed', reason: 'wrong_password' }, request);
    await flush();
    expect(state.rows).toHaveLength(1);
  });

  it('sends one email and one unnamed channel post for a burst, then stays quiet', async () => {
    for (let i = 0; i < 8; i += 1) {
      recordStaffSignIn({ email: 'casey@example.org' }, { kind: 'password_failed', reason: 'wrong_password' }, request);
    }
    await flush();
    expect(state.rows.filter((r) => r.action === 'staff_sign_in_failed')).toHaveLength(8);
    expect(state.rows.filter((r) => r.action === 'staff_sign_in_alert')).toEqual([
      expect.objectContaining({ targetId: 'staff-1', actorUserId: null, metadata: { alert: 'repeated_password_failures', count: 5, ip: '203.0.113.9' } }),
    ]);
    expect(state.rows.filter((r) => r.action === 'staff_sign_in_alert_sent')).toHaveLength(1);
    expect(state.statements.filter((s) => s.includes('pg_try_advisory_xact_lock'))).toEqual([
      expect.stringContaining('staff-sign-in-alert:repeated_password_failures:staff-1'),
    ]);
    expect(sendStaffSignInAlertEmail).toHaveBeenCalledTimes(1);
    expect(sendStaffSignInAlertEmail).toHaveBeenCalledWith({
      kind: 'repeated_password_failures',
      count: 5,
      account: { name: 'Casey Example', email: 'casey@example.org' },
      ip: '203.0.113.9',
    });
    expect(notifyDiscord).toHaveBeenCalledTimes(1);
    const post = JSON.stringify(vi.mocked(notifyDiscord).mock.calls[0]);
    expect(post).not.toMatch(/casey|203\.0\.113/i);
  });

  it('records a correct password that still needs a code, without alerting', async () => {
    recordStaffSignIn({ userId: 'staff-1' }, { kind: 'password_accepted', next: 'code' }, request);
    await flush();
    expect(state.rows.map((r) => r.action)).toEqual(['staff_sign_in_password_accepted']);
    expect(sendStaffSignInAlertEmail).not.toHaveBeenCalled();
  });

  it('leaves the alert to whoever already holds its lock', async () => {
    state.locked = false;
    recordStaffSignIn({ userId: 'staff-1' }, { kind: 'factor_enrolled' }, request);
    await flush();
    expect(state.rows.map((r) => r.action)).toEqual(['staff_second_factor_enrolled']);
    expect(sendStaffSignInAlertEmail).not.toHaveBeenCalled();
  });

  it('looks the person up after the response when asked to, and records nothing if that fails', async () => {
    const lookup = vi.fn(async () => ({ userId: 'staff-1' }));
    recordStaffSignIn(lookup, { kind: 'code_failed' }, request);
    expect(lookup).not.toHaveBeenCalled();
    await flush();
    expect(state.rows.map((r) => r.action)).toEqual(['staff_sign_in_code_failed']);

    recordStaffSignIn(async () => { throw new Error('session gone'); }, { kind: 'code_failed' }, request);
    await flush();
    expect(state.rows).toHaveLength(1);
    expect(captureApiError).toHaveBeenCalledTimes(1);
  });

  it('records a sign-in from an emailed link without alerting', async () => {
    recordStaffSignIn({ userId: 'staff-1' }, { kind: 'link_used' }, request);
    await flush();
    expect(state.rows.map((r) => r.action)).toEqual(['staff_sign_in_link_used']);
  });

  it('still marks the alert as sent when only the channel post fails', async () => {
    vi.mocked(notifyDiscord).mockRejectedValueOnce(new Error('channel down'));
    recordStaffSignIn({ userId: 'staff-1' }, { kind: 'factor_enrolled' }, request);
    await flush();
    expect(state.rows.map((r) => r.action)).toEqual(['staff_second_factor_enrolled', 'staff_sign_in_alert', 'staff_sign_in_alert_sent']);
    expect(captureApiError).toHaveBeenCalledWith(expect.objectContaining({ message: 'channel down' }), expect.anything());
  });

  it('sends the alert again two minutes after an email that failed', async () => {
    vi.mocked(sendStaffSignInAlertEmail).mockResolvedValueOnce({ ok: false, error: 'provider down' });
    recordStaffSignIn({ userId: 'staff-1' }, { kind: 'factor_enrolled' }, request);
    await flush();
    recordStaffSignIn({ userId: 'staff-1' }, { kind: 'factor_enrolled' }, request);
    await flush();
    expect(sendStaffSignInAlertEmail).toHaveBeenCalledTimes(1);

    for (const row of state.rows) row.createdAt = new Date(row.createdAt.getTime() - 3 * 60_000);
    recordStaffSignIn({ userId: 'staff-1' }, { kind: 'factor_enrolled' }, request);
    await flush();
    expect(sendStaffSignInAlertEmail).toHaveBeenCalledTimes(2);
  });

  it('reports an alert email that could not be sent', async () => {
    vi.mocked(sendStaffSignInAlertEmail).mockResolvedValue({ ok: false, error: 'provider down' });
    recordStaffSignIn({ userId: 'staff-1' }, { kind: 'factor_enrolled' }, request);
    await flush();
    expect(notifyDiscord).toHaveBeenCalledTimes(1);
    expect(state.rows.map((r) => r.action)).not.toContain('staff_sign_in_alert_sent');
    expect(captureApiError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('provider down') }),
      expect.objectContaining({ extra: { alert: 'factor_enrolled' } }),
    );
  });

  it('reports a failed write and never throws at the caller', async () => {
    vi.mocked(prisma.$transaction).mockRejectedValueOnce(new Error('pool timeout'));
    expect(() =>
      recordStaffSignIn({ email: 'casey@example.org' }, { kind: 'password_failed', reason: 'wrong_password' }, request),
    ).not.toThrow();
    await expect(flush()).resolves.toBeUndefined();
    expect(captureApiError).toHaveBeenCalledWith(expect.objectContaining({ message: 'pool timeout' }), expect.anything());
  });
});
