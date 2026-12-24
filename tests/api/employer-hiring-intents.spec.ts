// @vitest-environment node
/**
 * GET/POST /api/employer/hiring-intents lists and creates intents for the
 * caller employer. Unsigned is 401 before the employer lookup. A non-employer
 * is 403 before parse. GET take is 50. POST currently says "Unable to save
 * intent" on create throw (pinned). Caller employerId writes live in
 * partner-employer-authz-matrix.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getEmployerForUser: vi.fn(),
  findMany: vi.fn(),
  create: vi.fn(),
  captureApiError: vi.fn(),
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
  getEmployerForUser: h.getEmployerForUser,
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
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
    employerHiringIntent: { findMany: h.findMany, create: h.create },
  },
}));

const { GET, POST } = await import('@/app/api/employer/hiring-intents/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const EMPLOYER_ID = '550e8400-e29b-41d4-a716-446655440020';
const INTENT_ID = '550e8400-e29b-41d4-a716-446655440030';

const VALID = {
  programSlug: 'it-support',
  seatCount: 4,
  startBy: '2026-03-15',
  mouUrl: '',
  notes: 'Need four help-desk seats',
};

function getRequest() {
  return new Request('http://localhost/api/employer/hiring-intents');
}

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/employer/hiring-intents', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('GET /api/employer/hiring-intents leftover list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.findMany.mockResolvedValue([{ id: INTENT_ID }]);
  });

  it('returns 401 before the employer lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('returns 403 before SQL when the caller is not an employer', async () => {
    h.getEmployerForUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('lists the caller employer intents with take 50', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ intents: [{ id: INTENT_ID }] });
    expect(h.findMany).toHaveBeenCalledWith({
      where: { employerId: EMPLOYER_ID },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
  });

  it('returns 500 when the list throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('POST /api/employer/hiring-intents leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getEmployerForUser.mockResolvedValue({ employerId: EMPLOYER_ID });
    h.create.mockResolvedValue({ id: INTENT_ID, programSlug: 'it-support' });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(401);
    expect(h.getEmployerForUser).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not an employer', async () => {
    h.getEmployerForUser.mockResolvedValue(null);
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(403);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without a write', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('stores startBy at noon UTC-local and blank mouUrl as null', async () => {
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(200);
    expect(h.create).toHaveBeenCalledWith({
      data: {
        employerId: EMPLOYER_ID,
        programSlug: 'it-support',
        seatCount: 4,
        startBy: new Date('2026-03-15T12:00:00'),
        mouUrl: null,
        notes: 'Need four help-desk seats',
      },
    });
  });

  it('currently says Unable to save intent when create throws', async () => {
    h.create.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Unable to save intent' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});
