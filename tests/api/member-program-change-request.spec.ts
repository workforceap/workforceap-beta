// @vitest-environment node
/**
 * GET/POST /api/member/program-change-request is the member program-switch
 * queue. Unsigned is 401. GET is caller userId, take 100. POST currently
 * provisions before parse (pinned). A pending row 409s without create.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureUserInDb: vi.fn(),
  org: vi.fn(),
  findMany: vi.fn(),
  findFirst: vi.fn(),
  create: vi.fn(),
  userFindUnique: vi.fn(),
  captureApiError: vi.fn(),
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

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.org,
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/audit', () => ({ auditLog: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: vi.fn(async () => undefined) }));

vi.mock('@/lib/db/prisma', () => {
  const tx = {
    programChangeRequest: {
      findMany: h.findMany,
      findFirst: h.findFirst,
      create: h.create,
    },
    user: { findUnique: h.userFindUnique },
  };
  return {
    prisma: {
      $transaction: vi.fn(async (fn: (client: typeof tx) => unknown) => fn(tx)),
    },
  };
});

const { GET, POST } = await import('@/app/api/member/program-change-request/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const ROW = {
  id: 'req-1',
  currentProgramSlug: 'cyber',
  requestedProgramSlug: 'it-support',
  reason: 'A different career direction',
  status: 'PENDING',
  adminNote: null,
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  reviewedAt: null,
};

function postRequest(body?: unknown) {
  return new NextRequest('http://localhost/api/member/program-change-request', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('GET /api/member/program-change-request leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.findMany.mockResolvedValue([ROW]);
  });

  it('returns 401 before the list when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(new Request('http://localhost/api/member/program-change-request') as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('lists only the caller userId and takes 100', async () => {
    const res = await GET(new Request('http://localhost/api/member/program-change-request') as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      requests: [{ ...ROW, createdAt: ROW.createdAt.toISOString() }],
    });
    expect(h.findMany).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        currentProgramSlug: true,
        requestedProgramSlug: true,
        reason: true,
        status: true,
        adminNote: true,
        createdAt: true,
        reviewedAt: true,
      },
      take: 100,
    });
  });

  it('returns 500 Failed to load requests when the list throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(new Request('http://localhost/api/member/program-change-request') as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to load requests' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});

describe('POST /api/member/program-change-request leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.org.mockResolvedValue(ORG_ID);
    h.userFindUnique.mockResolvedValue({
      enrolledProgram: 'cyber',
      courseEnrollments: [],
    });
    h.findFirst.mockResolvedValue(null);
    h.create.mockResolvedValue({ id: 'req-1' });
  });

  it('returns 401 before provision when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(
      postRequest({ requestedProgramSlug: 'it-support', reason: 'A different career direction' }),
    );
    expect(res.status).toBe(401);
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('currently provisions before parse (pinned)', async () => {
    const res = await POST(postRequest('{'));
    expect(res.status).toBe(400);
    expect(h.ensureUserInDb).toHaveBeenCalledWith(expect.objectContaining({ id: USER_ID }));
    expect(h.create).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.error).toBe('Invalid data');
  });

  it('returns 400 when the reason is too short', async () => {
    const res = await POST(postRequest({ requestedProgramSlug: 'it-support', reason: 'short' }));
    expect(res.status).toBe(400);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 409 without create when a pending request already exists', async () => {
    h.findFirst.mockResolvedValue({ id: 'existing' });
    const res = await POST(
      postRequest({ requestedProgramSlug: 'it-support', reason: 'A different career direction' }),
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'You already have a pending program change request.' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('writes the caller userId', async () => {
    const res = await POST(
      postRequest({ requestedProgramSlug: 'it-support', reason: 'A different career direction' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, id: 'req-1' });
    expect(h.create).toHaveBeenCalledWith({
      data: {
        userId: USER_ID,
        currentProgramSlug: 'cyber',
        requestedProgramSlug: 'it-support',
        reason: 'A different career direction',
      },
    });
  });

  it('returns 500 Could not submit request when create throws', async () => {
    h.create.mockRejectedValue(new Error('db down'));
    const res = await POST(
      postRequest({ requestedProgramSlug: 'it-support', reason: 'A different career direction' }),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Could not submit request' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});
