// @vitest-environment node
/**
 * POST /api/admin/members/[id]/counselor assigns a caseload counselor
 * and emails the member. Unsigned is 401 before parse. Non-admin is 403
 * before parse. Notification wording stays in admin-members-counselor.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findMember: vi.fn(),
  findCounselor: vi.fn(),
  assign: vi.fn(),
  sendEmail: vi.fn(),
  createNotification: vi.fn(),
  notifyCounselor: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {},
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  isAdmin: h.isAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({
        user: { findFirst: h.findMember },
        counselor: { findFirst: h.findCounselor },
      }),
    ),
  },
}));

vi.mock('@/lib/counselor/assignment', () => ({
  assignMemberCounselor: (...args: unknown[]) => h.assign(...args),
}));

vi.mock('@/lib/email', () => ({
  sendCounselorAssignedEmail: (...args: unknown[]) => h.sendEmail(...args),
}));

vi.mock('@/lib/notifications/create', () => ({
  createNotification: (...args: unknown[]) => h.createNotification(...args),
}));

vi.mock('@/lib/counselor/staffAssignmentNotify', () => ({
  notifyCounselorOfStaffAssignment: (...args: unknown[]) => h.notifyCounselor(...args),
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  auditRequestMeta: vi.fn(() => ({})),
  logAuditEvent: vi.fn(async () => undefined),
}));

const { POST } = await import('@/app/api/admin/members/[id]/counselor/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const COUNSELOR_USER_ID = '550e8400-e29b-41d4-a716-446655440004';
const COUNSELOR_ROW_ID = '550e8400-e29b-41d4-a716-446655440005';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';
const THREAD_ID = '550e8400-e29b-41d4-a716-446655440006';

function post(body: unknown, id = MEMBER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/members/${id}/counselor`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ id }) },
  );
}

describe('POST /api/admin/members/[id]/counselor leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findMember.mockResolvedValue({
      id: MEMBER_ID,
      email: 'jane@example.test',
      fullName: 'Jane Doe',
      organizationId: ORG_ID,
    });
    h.findCounselor.mockResolvedValue({
      id: COUNSELOR_ROW_ID,
      userId: COUNSELOR_USER_ID,
      active: true,
      user: { id: COUNSELOR_USER_ID, fullName: 'Counselor Alice' },
    });
    h.assign.mockResolvedValue({
      thread: { id: THREAD_ID },
      previousCounselorUserId: null,
      previousCounselorName: null,
    });
    h.sendEmail.mockResolvedValue({ ok: true });
    h.createNotification.mockResolvedValue(undefined);
    h.notifyCounselor.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ counselorUserId: COUNSELOR_USER_ID });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.assign).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await post({ counselorUserId: COUNSELOR_USER_ID });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.assign).not.toHaveBeenCalled();
  });

  it('returns 400 without org lookup when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findMember).not.toHaveBeenCalled();
  });

  it('returns 400 without lookup when counselorUserId is missing', async () => {
    const res = await post({});
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Required' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.assign).not.toHaveBeenCalled();
  });

  it('returns 404 without an assignment for a foreign member', async () => {
    h.findMember.mockResolvedValue(null);
    const res = await post({ counselorUserId: COUNSELOR_USER_ID }, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.findMember).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID, deletedAt: null, organizationId: ORG_ID },
      select: { id: true, email: true, fullName: true, organizationId: true },
    });
    expect(h.findCounselor).not.toHaveBeenCalled();
    expect(h.assign).not.toHaveBeenCalled();
  });

  it('returns 400 without an assignment for a foreign or inactive counselor', async () => {
    h.findCounselor.mockResolvedValue(null);
    const res = await post({ counselorUserId: COUNSELOR_USER_ID });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Counselor not found or inactive' });
    expect(h.findCounselor).toHaveBeenCalledWith({
      where: {
        userId: COUNSELOR_USER_ID,
        active: true,
        user: { organizationId: ORG_ID, deletedAt: null },
      },
      include: { user: { select: { id: true, fullName: true } } },
    });
    expect(h.assign).not.toHaveBeenCalled();
  });

  it('assigns under the actor org and emails the stored member address', async () => {
    const res = await post({ counselorUserId: COUNSELOR_USER_ID });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      counselorName: 'Counselor Alice',
      notificationEmailSent: true,
    });
    expect(h.assign).toHaveBeenCalledWith(expect.anything(), {
      memberId: MEMBER_ID,
      organizationId: ORG_ID,
      counselorUserId: COUNSELOR_USER_ID,
    });
    expect(h.sendEmail).toHaveBeenCalledWith({
      to: 'jane@example.test',
      memberFullName: 'Jane Doe',
      counselorFullName: 'Counselor Alice',
      orgId: ORG_ID,
    });
  });

  it('returns 500 when the assignment write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.assign.mockRejectedValue(new Error('db down'));
    const res = await post({ counselorUserId: COUNSELOR_USER_ID });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
