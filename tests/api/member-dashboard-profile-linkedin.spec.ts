// @vitest-environment node
/**
 * PATCH /api/member/dashboard-profile stores the member's own LinkedIn URL in
 * `Profile.profileLinkedin`, which admin and employer pages render as
 * `<a href>`. Anything other than an https linkedin.com URL without userinfo
 * is rejected with 400 before any database write; valid URLs are stored in
 * canonical form and blank values clear the field.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  transaction: vi.fn(),
  userUpdate: vi.fn(),
  profileUpsert: vi.fn(),
  invalidateMemberState: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => {
      h.transaction();
      return fn({ user: { update: h.userUpdate }, profile: { upsert: h.profileUpsert } });
    }),
  },
}));

vi.mock('@/lib/member/getMemberState', () => ({
  invalidateMemberState: h.invalidateMemberState,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: h.logAuditEvent }));

const { PATCH } = await import('@/app/api/member/dashboard-profile/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440010';

const BASE = {
  firstName: 'Ada',
  lastName: 'Lovelace',
  phone: '(555) 010-0000',
  address: '123 Main Street',
  bio: null,
};

function patch(linkedin: unknown) {
  return PATCH(
    new Request('http://localhost/api/member/dashboard-profile', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...BASE, linkedin }),
    }),
  );
}

function storedLinkedin() {
  expect(h.profileUpsert).toHaveBeenCalledTimes(1);
  const arg = h.profileUpsert.mock.calls[0][0];
  expect(arg.create.profileLinkedin).toBe(arg.update.profileLinkedin);
  return arg.update.profileLinkedin;
}

describe('PATCH /api/member/dashboard-profile LinkedIn URL', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.userUpdate.mockResolvedValue({});
    h.profileUpsert.mockResolvedValue({});
    h.invalidateMemberState.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it.each([
    ['javascript: scheme', 'javascript:alert(1)'],
    ['data: URL', 'data:text/html,<script>alert(1)</script>'],
    ['http: (not https)', 'http://www.linkedin.com/in/ada'],
    ['linkedin.com only in the query string', 'https://evil.test/?x=linkedin.com'],
    ['look-alike host', 'https://linkedin.com.evil.test/in/ada'],
    ['look-alike host without a dot boundary', 'https://evillinkedin.com/in/ada'],
    ['userinfo before the host', 'https://ada:secret@www.linkedin.com/in/ada'],
    ['username only', 'https://ada@linkedin.com/in/ada'],
    ['userinfo hiding the real host', 'https://linkedin.com@evil.test/in/ada'],
    ['scheme-less value', 'linkedin.com/in/ada'],
    ['over-length value', `https://www.linkedin.com/in/${'a'.repeat(300)}`],
  ])('rejects %s with 400 and writes nothing', async (_label, linkedin) => {
    const res = await patch(linkedin);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Provide a valid LinkedIn profile URL' });
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.userUpdate).not.toHaveBeenCalled();
    expect(h.profileUpsert).not.toHaveBeenCalled();
    expect(h.invalidateMemberState).not.toHaveBeenCalled();
  });

  it('rejects a value whose canonical form grows past 300 characters', async () => {
    // 290 raw characters, but each space becomes %20 when canonicalized.
    const raw = `https://www.linkedin.com/in/a${' b'.repeat(130)}`;
    expect(raw.length).toBeLessThanOrEqual(300);
    const res = await patch(raw);
    expect(res.status).toBe(400);
    expect(h.profileUpsert).not.toHaveBeenCalled();
  });

  it.each([
    ['www host', 'https://www.linkedin.com/in/ada-lovelace', 'https://www.linkedin.com/in/ada-lovelace'],
    ['bare host, surrounding whitespace', '  https://linkedin.com/in/ada  ', 'https://linkedin.com/in/ada'],
    ['upper-case host and trailing slash', 'HTTPS://WWW.LinkedIn.com/in/Ada/', 'https://www.linkedin.com/in/Ada/'],
    ['country subdomain', 'https://uk.linkedin.com/in/ada', 'https://uk.linkedin.com/in/ada'],
    ['bare origin', 'https://www.linkedin.com', 'https://www.linkedin.com/'],
  ])('stores a valid URL in canonical form (%s)', async (_label, input, expected) => {
    const res = await patch(input);
    expect(res.status).toBe(200);
    expect(storedLinkedin()).toBe(expected);
  });

  it('accepts a canonical URL of exactly 300 characters', async () => {
    const prefix = 'https://www.linkedin.com/in/';
    const url = prefix + 'a'.repeat(300 - prefix.length);
    const res = await patch(url);
    expect(res.status).toBe(200);
    expect(storedLinkedin()).toBe(url);
  });

  it.each([
    ['null', null],
    ['empty string', ''],
    ['whitespace', '   '],
  ])('clears the field when the value is %s', async (_label, linkedin) => {
    const res = await patch(linkedin);
    expect(res.status).toBe(200);
    expect(storedLinkedin()).toBeNull();
  });

  it('still requires the linkedin key (unchanged contract)', async () => {
    const res = await PATCH(
      new Request('http://localhost/api/member/dashboard-profile', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(BASE),
      }),
    );
    expect(res.status).toBe(400);
    expect(h.profileUpsert).not.toHaveBeenCalled();
  });
});
