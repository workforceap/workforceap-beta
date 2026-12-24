// @vitest-environment node
/**
 * PATCH /api/member/job-applications/[id] updates the caller's tracker row.
 * Unsigned is 401 before parse. Invalid JSON 400 lives in
 * sec-pack-2b-validation-bounds. A foreign id is 404 "Application not found"
 * without update. CLOSED currently maps to REJECTED (pinned). Inner throw
 * currently says "Database error" (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureUserInDb: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  trackEvent: vi.fn(),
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

vi.mock('@/lib/auth/ensureUser', () => ({
  ensureUserInDb: h.ensureUserInDb,
}));

vi.mock('@/lib/events/track', () => ({
  trackEvent: h.trackEvent,
}));

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    jobApplication: { findFirst: h.findFirst, update: h.update },
  },
}));

const { PATCH } = await import('@/app/api/member/job-applications/[id]/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const APP_ID = '550e8400-e29b-41d4-a716-446655440040';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-446655440041';

function params(id = APP_ID) {
  return { params: Promise.resolve({ id }) };
}

function patchRequest(id: string, body?: unknown) {
  return new Request(`http://localhost/api/member/job-applications/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('PATCH /api/member/job-applications/[id] leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.findFirst.mockResolvedValue({ id: APP_ID, status: 'APPLIED' });
    h.update.mockResolvedValue({ id: APP_ID, status: 'INTERVIEWING', role: 'Help desk' });
    h.trackEvent.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await PATCH(patchRequest(APP_ID, { status: 'INTERVIEWING' }) as never, params());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 404 without update when the row is not the caller\'s', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await PATCH(patchRequest(FOREIGN_ID, { notes: 'leave a note' }) as never, params(FOREIGN_ID));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Application not found' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID, userId: USER_ID },
      select: { id: true, status: true },
    });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('maps CLOSED to REJECTED and logs a status change for the caller', async () => {
    h.update.mockResolvedValue({ id: APP_ID, status: 'REJECTED' });
    const res = await PATCH(patchRequest(APP_ID, { status: 'CLOSED' }) as never, params());
    expect(res.status).toBe(200);
    expect(h.update).toHaveBeenCalledWith({
      where: { id: APP_ID },
      data: { status: 'REJECTED' },
    });
    expect(h.trackEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        eventName: 'application_status_changed',
        entityId: APP_ID,
      }),
    );
  });

  it('slices notes to 2000 characters', async () => {
    const notes = 'n'.repeat(2005);
    const res = await PATCH(patchRequest(APP_ID, { notes }) as never, params());
    expect(res.status).toBe(200);
    expect(h.update.mock.calls[0][0].data.notes).toBe('n'.repeat(2000));
    expect(h.trackEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: 'application_updated', userId: USER_ID }),
    );
  });

  it('currently says Database error when update throws', async () => {
    h.update.mockRejectedValue(new Error('db down'));
    const res = await PATCH(patchRequest(APP_ID, { notes: 'x' }) as never, params());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Database error' });
  });
});
