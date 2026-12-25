import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.hoisted(() => vi.fn());
vi.mock('@/lib/email/send', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendBrandedEmailOrThrowOnSkip: send,
}));

import { sendStaffSignInAlertEmail } from '@/lib/email';
import type { StaffSignInAlertKind } from '@/lib/auth/staffSignInAlerts';

beforeEach(() => {
  send.mockReset().mockResolvedValue(undefined);
  vi.stubEnv('RESEND_API_KEY', 're_test_not_a_key');
  vi.stubEnv('EMAIL_TO_ADMIN', 'ops@example.org');
});
afterEach(() => vi.unstubAllEnvs());

const account = { name: '<b>Casey</b>', email: 'casey@example.org' };
const message = () => send.mock.calls[0][1] as { to: string[]; subject: string; html: string };

describe('sendStaffSignInAlertEmail', () => {
  it('goes to the admin inbox with the account, address, count and next step', async () => {
    expect(await sendStaffSignInAlertEmail({ kind: 'repeated_password_failures', count: 5, account, ip: '203.0.113.9' })).toEqual({ ok: true });
    expect(message().to).toEqual(['ops@example.org']);
    expect(message().subject).toBe('Staff sign-in alert: repeated wrong passwords');
    expect(message().html).toContain('entered 5 times');
    expect(message().html).toContain('casey@example.org');
    expect(message().html).toContain('203.0.113.9');
    expect(message().html).toContain('/admin/users');
    expect(message().html).toContain('&lt;b&gt;Casey&lt;/b&gt;');
    expect(message().html).not.toContain('<b>Casey</b>');
  });

  it('never puts the account in the subject line', async () => {
    const kinds: StaffSignInAlertKind[] = ['repeated_password_failures', 'repeated_code_failures', 'several_accounts', 'signed_in_after_failures', 'factor_enrolled'];
    for (const kind of kinds) await sendStaffSignInAlertEmail({ kind, count: 3, account, ip: null });
    expect(send).toHaveBeenCalledTimes(kinds.length);
    for (const [, sent] of send.mock.calls) expect(sent.subject).not.toMatch(/casey/i);
  });

  it('says when it could not be sent', async () => {
    send.mockRejectedValueOnce(new Error('provider down'));
    expect(await sendStaffSignInAlertEmail({ kind: 'factor_enrolled', count: 1, account, ip: null })).toEqual({ ok: false, error: 'provider down' });
  });
});
