// @vitest-environment node
/**
 * PATCH/DELETE /api/member/applications/[id] mutate the caller's tracker row.
 * Unsigned is 401 before provision. Currently provisions and looks up before
 * parse (pinned). A foreign id is 404 without update/delete. SAVED → APPLIED
 * awards points. Inner throw currently says "Database error" (pinned).
 * Status-event shape lives in application-status-events.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureUserInDb: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  awardPoints: vi.fn(),
  recordApplicationStatusChange: vi.fn(),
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

vi.mock('@/lib/member/points', () => ({
  awardPoints: h.awardPoints,
}));

vi.mock('@/lib/member/applicationStatusEvent', () => ({
  recordApplicationStatusChange: h.recordApplicationStatusChange,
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
    jobApplication: { findFirst: h.findFirst, update: h.update, delete: h.delete },
  },
}));

const { PATCH, DELETE } = await import('@/app/api/member/applications/[id]/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const APP_ID = '550e8400-e29b-41d4-a716-446655440040';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-446655440041';

function params(id = APP_ID) {
  return { params: Promise.resolve({ id }) };
}

function request(method: string, id: string, body?: unknown) {
  return new Request(`http://localhost/api/member/applications/${id}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('PATCH /api/member/applications/[id] leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.findFirst.mockResolvedValue({ id: APP_ID, userId: USER_ID, status: 'SAVED' });
    h.update.mockResolvedValue({ id: APP_ID, status: 'APPLIED' });
    h.awardPoints.mockResolvedValue({ awarded: true });
    h.recordApplicationStatusChange.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before provision when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await PATCH(request('PATCH', APP_ID, { status: 'APPLIED' }) as never, params());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('currently provisions and looks up before parse', async () => {
    const res = await PATCH(request('PATCH', APP_ID, '{') as never, params());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.ensureUserInDb).toHaveBeenCalled();
    expect(h.findFirst).toHaveBeenCalledWith({ where: { id: APP_ID, userId: USER_ID } });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 404 without update when the row is not the caller\'s', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await PATCH(request('PATCH', FOREIGN_ID, { status: 'APPLIED' }) as never, params(FOREIGN_ID));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(h.findFirst).toHaveBeenCalledWith({ where: { id: FOREIGN_ID, userId: USER_ID } });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('awards points when SAVED moves to APPLIED for the caller', async () => {
    const res = await PATCH(request('PATCH', APP_ID, { status: 'APPLIED' }) as never, params());
    expect(res.status).toBe(200);
    expect(h.update).toHaveBeenCalledWith({
      where: { id: APP_ID },
      data: { status: 'APPLIED' },
    });
    expect(h.awardPoints).toHaveBeenCalledWith(USER_ID, 'job_application', APP_ID);
    expect(h.recordApplicationStatusChange).toHaveBeenCalledWith({
      userId: USER_ID,
      applicationId: APP_ID,
      previousStatus: 'SAVED',
      nextStatus: 'APPLIED',
      sourcePage: '/dashboard/job-applications',
    });
  });

  it('currently says Database error when update throws', async () => {
    h.update.mockRejectedValue(new Error('db down'));
    const res = await PATCH(request('PATCH', APP_ID, { notes: 'x' }) as never, params());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Database error' });
  });
});

describe('DELETE /api/member/applications/[id] leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.findFirst.mockResolvedValue({ id: APP_ID, userId: USER_ID });
    h.delete.mockResolvedValue({ id: APP_ID });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before provision when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await DELETE(request('DELETE', APP_ID) as never, params());
    expect(res.status).toBe(401);
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.delete).not.toHaveBeenCalled();
  });

  it('returns 404 without delete when the row is not the caller\'s', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await DELETE(request('DELETE', FOREIGN_ID) as never, params(FOREIGN_ID));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(h.findFirst).toHaveBeenCalledWith({ where: { id: FOREIGN_ID, userId: USER_ID } });
    expect(h.delete).not.toHaveBeenCalled();
  });

  it('deletes the caller-owned row', async () => {
    const res = await DELETE(request('DELETE', APP_ID) as never, params());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(h.delete).toHaveBeenCalledWith({ where: { id: APP_ID } });
  });

  it('currently says Database error when delete throws', async () => {
    h.delete.mockRejectedValue(new Error('db down'));
    const res = await DELETE(request('DELETE', APP_ID) as never, params());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Database error' });
  });
});
