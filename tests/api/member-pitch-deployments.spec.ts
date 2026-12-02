// @vitest-environment node
/**
 * GET/POST /api/member/pitch-deployments are caller-userId only. Unsigned is
 * 401. POST requires an employer string and a known outcome enum. Employer
 * text is trimmed and sliced to 200.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findMany: vi.fn(),
  persistEvent: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextResponse: MockNextResponse };
});

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/events/track', () => ({
  persistEvent: h.persistEvent,
  trackEvent: vi.fn(),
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
    memberEvent: { findMany: h.findMany },
  },
}));

const { GET, POST } = await import('@/app/api/member/pitch-deployments/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const EVENT_ID = '550e8400-e29b-41d4-a716-446655440020';
const CREATED_AT = new Date('2026-11-01T12:00:00.000Z');
const METADATA = { employer: 'Acme Clinic', usedAt: '2026-11-01T12:00:00.000Z', outcome: 'pending' };

function getRequest() {
  return new Request('http://localhost/api/member/pitch-deployments');
}

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/member/pitch-deployments', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('GET /api/member/pitch-deployments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.findMany.mockResolvedValue([{ id: EVENT_ID, metadata: METADATA, createdAt: CREATED_AT }]);
  });

  it('returns 401 without listing when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('lists pitch_deployed events for the caller userId only', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(h.findMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, eventName: 'pitch_deployed' },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: { id: true, metadata: true, createdAt: true },
    });
    expect(await res.json()).toEqual({
      deployments: [{ id: EVENT_ID, metadata: METADATA, createdAt: CREATED_AT.toISOString() }],
    });
  });

  it('returns 500 when listing throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('POST /api/member/pitch-deployments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.persistEvent.mockResolvedValue({ id: EVENT_ID, metadata: METADATA, createdAt: CREATED_AT });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 without writing when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ employer: 'Acme Clinic' }) as never);
    expect(res.status).toBe(401);
    expect(h.persistEvent).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without writing', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.persistEvent).not.toHaveBeenCalled();
  });

  it('returns 400 when employer is missing or blank', async () => {
    for (const body of [{}, { employer: '   ' }]) {
      h.persistEvent.mockClear();
      const res = await POST(postRequest(body) as never);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'employer is required' });
      expect(h.persistEvent).not.toHaveBeenCalled();
    }
  });

  it('returns 400 for an unknown outcome without writing', async () => {
    const res = await POST(postRequest({ employer: 'Acme Clinic', outcome: 'hired' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid outcome' });
    expect(h.persistEvent).not.toHaveBeenCalled();
  });

  it('persists a trimmed, sliced employer on the caller userId and defaults outcome to pending', async () => {
    const employer = `  ${'A'.repeat(201)}  `;
    const res = await POST(postRequest({ employer, usedAt: '2026-11-01T12:00:00.000Z' }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      deployment: { id: EVENT_ID, metadata: METADATA, createdAt: CREATED_AT.toISOString() },
    });
    expect(h.persistEvent).toHaveBeenCalledWith(
      {
        userId: USER_ID,
        eventName: 'pitch_deployed',
        entityType: 'elevator_pitch',
        sourcePage: '/dashboard/ai-tools/elevator-pitch',
        metadata: {
          employer: 'A'.repeat(200),
          usedAt: '2026-11-01T12:00:00.000Z',
          outcome: 'pending',
        },
      },
      expect.anything(),
    );
  });

  it('returns 500 when persist throws', async () => {
    h.persistEvent.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({ employer: 'Acme Clinic' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
