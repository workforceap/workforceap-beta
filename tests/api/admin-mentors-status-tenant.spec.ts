// @vitest-environment node
/**
 * PATCH /api/admin/mentors/[id] approves / activates / deactivates a mentor
 * and can email the mentor. An org admin may act only on mentors whose user
 * is in their org (same scope as the /admin/mentors server action); a
 * super-admin acts platform-wide. A foreign mentor id is a 404 with no write
 * and no approval email, and an unknown action never reaches the database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { escapeHtml } from '@/lib/email/escapeHtml';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  updateMany: vi.fn(),
  txFindFirst: vi.fn(),
  getResend: vi.fn(),
  send: vi.fn(),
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

vi.mock('@/lib/auth/roles', () => ({
  isAdmin: h.isAdmin,
  isSuperAdmin: h.isSuperAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    mentor: { findFirst: h.findFirst, updateMany: h.updateMany },
    $transaction: vi.fn(async (arg: unknown) => {
      if (typeof arg === 'function') {
        return (arg as (tx: { mentor: { findFirst: typeof h.txFindFirst } }) => unknown)({
          mentor: { findFirst: h.txFindFirst },
        });
      }
      return Promise.all(arg as Promise<unknown>[]);
    }),
  },
}));

vi.mock('@/lib/email', () => ({
  getResend: h.getResend,
}));

vi.mock('@/lib/email/send', () => ({
  sendBrandedEmailOrThrowOnSkip: h.send,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
  auditRequestMeta: vi.fn(() => ({})),
}));

const { PATCH } = await import('@/app/api/admin/mentors/[id]/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MENTOR_ID = '550e8400-e29b-41d4-a716-4466554400a1';
const FOREIGN_MENTOR_ID = '550e8400-e29b-41d4-a716-4466554400b0';

const scopedWhere = (id = MENTOR_ID) => ({ id, user: { organizationId: ORG_ID } });

function patch(body: unknown, id = MENTOR_ID) {
  return PATCH(
    new Request(`http://localhost/api/admin/mentors/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

function mentorRow(over: Record<string, unknown> = {}) {
  return {
    id: MENTOR_ID,
    fullName: 'Jordan Mentor',
    isActive: false,
    approvedAt: null,
    user: { email: 'jordan@mentors.test' },
    ...over,
  };
}

describe('PATCH /api/admin/mentors/[id] tenant scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue(mentorRow());
    h.updateMany.mockResolvedValue({ count: 1 });
    h.txFindFirst.mockResolvedValue(mentorRow({ isActive: true }));
    h.getResend.mockReturnValue(null);
    h.send.mockResolvedValue({ data: { id: 'email-1' }, error: null });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before any lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await patch({ action: 'approve' });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it('returns 403 before any lookup when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await patch({ action: 'approve' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.updateMany).not.toHaveBeenCalled();
  });

  it('scopes the lookup, the write and the re-read to the actor org', async () => {
    const res = await patch({ action: 'deactivate' });
    expect(res.status).toBe(200);
    expect(h.getActorOrganizationId).toHaveBeenCalledWith(ADMIN_ID);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: scopedWhere(),
      include: { user: { select: { email: true } } },
    });
    expect(h.updateMany).toHaveBeenCalledWith({ where: scopedWhere(), data: { isActive: false } });
    expect(h.txFindFirst).toHaveBeenCalledWith({ where: scopedWhere() });
    expect(await res.json()).toEqual({ mentor: mentorRow({ isActive: true }) });
  });

  it('returns 404 with no write and no email for a mentor in another org', async () => {
    h.getResend.mockReturnValue({});
    h.findFirst.mockResolvedValue(null);
    const res = await patch({ action: 'approve' }, FOREIGN_MENTOR_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(h.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: scopedWhere(FOREIGN_MENTOR_ID) }),
    );
    expect(h.updateMany).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.txFindFirst).not.toHaveBeenCalled();
    expect(h.auditLog).not.toHaveBeenCalled();
  });

  it('sends no approval email when the scoped write matches no row', async () => {
    h.getResend.mockReturnValue({});
    h.updateMany.mockResolvedValue({ count: 0 });
    const res = await patch({ action: 'approve' });
    expect(res.status).toBe(404);
    expect(h.send).not.toHaveBeenCalled();
    expect(h.auditLog).not.toHaveBeenCalled();
  });

  it('lets a super-admin act on any mentor without an org filter', async () => {
    h.isSuperAdmin.mockResolvedValue(true);
    const approve = await patch({ action: 'approve' }, FOREIGN_MENTOR_ID);
    expect(approve.status).toBe(200);
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findFirst.mock.calls[0][0].where).toEqual({ id: FOREIGN_MENTOR_ID });
    expect(h.updateMany).toHaveBeenCalledWith({
      where: { id: FOREIGN_MENTOR_ID },
      data: { isActive: true, approvedAt: expect.any(Date) },
    });
    expect(h.txFindFirst).toHaveBeenCalledWith({ where: { id: FOREIGN_MENTOR_ID } });

    const deactivate = await patch({ action: 'deactivate' }, FOREIGN_MENTOR_ID);
    expect(deactivate.status).toBe(200);
    expect(h.updateMany).toHaveBeenLastCalledWith({
      where: { id: FOREIGN_MENTOR_ID },
      data: { isActive: false },
    });
  });

  it('activates inside the actor org', async () => {
    const res = await patch({ action: 'activate' });
    expect(res.status).toBe(200);
    expect(h.updateMany).toHaveBeenCalledWith({ where: scopedWhere(), data: { isActive: true } });
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each([{ action: 'delete' }, { action: '' }, { action: 42 }, {}, 'not-json'])(
    'returns 400 with no database access for an unknown action (%j)',
    async (body) => {
      const res = await patch(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid action' });
      expect(h.findFirst).not.toHaveBeenCalled();
      expect(h.updateMany).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    },
  );

  it('approves without sending when Resend is not configured', async () => {
    const before = Date.now();
    const res = await patch({ action: 'approve' });
    const after = Date.now();
    expect(res.status).toBe(200);
    expect(h.updateMany).toHaveBeenCalledWith({
      where: scopedWhere(),
      data: { isActive: true, approvedAt: expect.any(Date) },
    });
    const approvedAt = h.updateMany.mock.calls[0][0].data.approvedAt as Date;
    expect(approvedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(approvedAt.getTime()).toBeLessThanOrEqual(after);
    expect(h.send).not.toHaveBeenCalled();
  });

  it('escapes a hostile mentor name in the approval email, sent after the scoped write', async () => {
    h.getResend.mockReturnValue({});
    h.findFirst.mockResolvedValue(mentorRow({ fullName: '<img src=x onerror=alert(1)>' }));
    const res = await patch({ action: 'approve' });
    expect(res.status).toBe(200);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.updateMany.mock.invocationCallOrder[0]).toBeLessThan(h.send.mock.invocationCallOrder[0]);
    const html = h.send.mock.calls[0][1].html as string;
    expect(html).toContain(escapeHtml('<img src=x onerror=alert(1)>'));
    expect(html).not.toContain('<img src=x onerror=alert(1)>');
    expect(h.send.mock.calls[0][1].to).toBe('jordan@mentors.test');
  });

  it('returns a generic 500 when the lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findFirst.mockRejectedValue(new Error('db down: secret host'));
    const res = await patch({ action: 'activate' });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.updateMany).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
