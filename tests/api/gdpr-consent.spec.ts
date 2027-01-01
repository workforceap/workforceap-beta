// @vitest-environment node
/**
 * GET/PATCH /api/gdpr/consent reads and writes the caller's communication
 * consent. Unsigned is 401 before SQL. PATCH currently says
 * "consentCommunications required" when the boolean is missing (pinned).
 * The member-events insert is keyed by caller userId.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  executeRaw: vi.fn(),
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
    profile: { findUnique: h.findUnique, update: h.update },
    $executeRaw: h.executeRaw,
  },
}));

const { GET, PATCH } = await import('@/app/api/gdpr/consent/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';

function getRequest() {
  return new Request('http://localhost/api/gdpr/consent');
}

function patchRequest(body?: unknown) {
  return new Request('http://localhost/api/gdpr/consent', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('GET /api/gdpr/consent leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.findUnique.mockResolvedValue({ consentTerms: true, consentCommunications: false });
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('reads the caller userId and returns the stored flags', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      select: { consentTerms: true, consentCommunications: true },
    });
    expect(await res.json()).toEqual({
      consentTerms: true,
      consentCommunications: false,
    });
  });

  it('defaults both flags to false when the profile row is missing', async () => {
    h.findUnique.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      consentTerms: false,
      consentCommunications: false,
    });
  });

  it('returns 500 when the profile read throws', async () => {
    h.findUnique.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('PATCH /api/gdpr/consent leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.update.mockResolvedValue({ userId: USER_ID });
    h.executeRaw.mockResolvedValue(1);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await PATCH(patchRequest({ consentCommunications: true }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.executeRaw).not.toHaveBeenCalled();
  });

  it('currently says consentCommunications required when the boolean is missing', async () => {
    const res = await PATCH(patchRequest({}) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'consentCommunications required' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('updates only the caller profile and logs the event under the caller userId', async () => {
    const res = await PATCH(patchRequest({ consentCommunications: true }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.update).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      data: { consentCommunications: true },
    });
    expect(h.executeRaw).toHaveBeenCalledTimes(1);
    expect(h.executeRaw.mock.calls[0][1]).toBe(USER_ID);
    const metadata = JSON.parse(h.executeRaw.mock.calls[0][2] as string) as {
      consentCommunications: boolean;
    };
    expect(metadata.consentCommunications).toBe(true);
  });

  it('returns 500 when the profile write throws', async () => {
    h.update.mockRejectedValue(new Error('db down'));
    const res = await PATCH(patchRequest({ consentCommunications: false }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
