// @vitest-environment node
/**
 * GET/PATCH /api/counselor/profile is the counselor's own row only.
 * Unsigned is 401. A non-counselor is 403 before lookup. Missing own row
 * is 404. PATCH currently stores a javascript: phone (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isCounselor: vi.fn(),
  findFirst: vi.fn(),
  updateUser: vi.fn(),
  updateManyProfile: vi.fn(),
  updateCounselor: vi.fn(),
  auditLog: vi.fn(),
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

vi.mock('@/lib/auth/roles', () => ({
  isCounselor: h.isCounselor,
}));

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    counselor: { findFirst: h.findFirst, update: h.updateCounselor },
    user: { update: h.updateUser },
    profile: { updateMany: h.updateManyProfile },
  },
}));

const { GET, PATCH } = await import('@/app/api/counselor/profile/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const COUNSELOR_ID = '550e8400-e29b-41d4-a716-446655440040';
const OWN = {
  id: COUNSELOR_ID,
  title: 'Career counselor',
  affiliation: 'WAP',
  partner: { name: 'North ISD' },
  user: { fullName: 'Casey Counselor', email: 'casey@example.test', phone: '512-555-0100' },
  _count: { assignments: 3 },
};

function getRequest() {
  return new Request('http://localhost/api/counselor/profile');
}

function patchRequest(body?: unknown) {
  return new Request('http://localhost/api/counselor/profile', {
    method: 'PATCH',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('GET /api/counselor/profile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'casey@example.test' });
    h.isCounselor.mockResolvedValue(true);
    h.findFirst.mockResolvedValue(OWN);
  });

  it('returns 401 before the staff check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(h.isCounselor).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 403 before lookup when the caller is not a counselor', async () => {
    h.isCounselor.mockResolvedValue(false);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.isCounselor).toHaveBeenCalledWith(USER_ID);
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('loads the caller userId active row only and returns own PII', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      profile: {
        fullName: 'Casey Counselor',
        email: 'casey@example.test',
        phone: '512-555-0100',
        title: 'Career counselor',
        affiliation: 'WAP',
        partnerName: 'North ISD',
        activeAssignments: 3,
      },
    });
    expect(h.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: USER_ID, active: true },
      }),
    );
  });

  it('returns 404 when the counselor has no active row', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Counselor profile not found' });
  });

  it('returns 500 when lookup throws', async () => {
    h.findFirst.mockRejectedValue(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});

describe('PATCH /api/counselor/profile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'casey@example.test' });
    h.isCounselor.mockResolvedValue(true);
    h.findFirst.mockResolvedValue({ id: COUNSELOR_ID });
    h.updateUser.mockResolvedValue({ id: USER_ID });
    h.updateManyProfile.mockResolvedValue({ count: 1 });
    h.updateCounselor.mockResolvedValue({ id: COUNSELOR_ID });
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before the staff check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await PATCH(patchRequest({ fullName: 'Casey Counselor' }) as never);
    expect(res.status).toBe(401);
    expect(h.isCounselor).not.toHaveBeenCalled();
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('returns 403 before parse when the caller is not a counselor', async () => {
    h.isCounselor.mockResolvedValue(false);
    const res = await PATCH(patchRequest({ fullName: 'Casey Counselor' }) as never);
    expect(res.status).toBe(403);
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without a write', async () => {
    const res = await PATCH(patchRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('returns 400 when fullName is too short', async () => {
    const res = await PATCH(patchRequest({ fullName: 'C' }) as never);
    expect(res.status).toBe(400);
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it('writes the caller userId and own counselor id only', async () => {
    const res = await PATCH(
      patchRequest({ fullName: '  Casey Counselor  ', phone: ' 512-555-0199 ', title: ' Lead ' }) as never,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { userId: USER_ID, active: true },
      select: { id: true },
    });
    expect(h.updateUser).toHaveBeenCalledWith({
      where: { id: USER_ID },
      data: { fullName: 'Casey Counselor', phone: '512-555-0199' },
    });
    expect(h.updateManyProfile).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      data: { profilePhone: '512-555-0199' },
    });
    expect(h.updateCounselor).toHaveBeenCalledWith({
      where: { id: COUNSELOR_ID },
      data: { title: 'Lead' },
      select: { id: true },
    });
  });

  it('currently stores a javascript: phone (pinned)', async () => {
    const res = await PATCH(patchRequest({ fullName: 'Casey Counselor', phone: 'javascript:alert(1)' }) as never);
    expect(res.status).toBe(200);
    expect(h.updateUser).toHaveBeenCalledWith({
      where: { id: USER_ID },
      data: { fullName: 'Casey Counselor', phone: 'javascript:alert(1)' },
    });
  });

  it('returns 404 without a write when the counselor has no active row', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await PATCH(patchRequest({ fullName: 'Casey Counselor' }) as never);
    expect(res.status).toBe(404);
    expect(h.updateUser).not.toHaveBeenCalled();
    expect(h.updateCounselor).not.toHaveBeenCalled();
  });

  it('returns 500 when the write throws', async () => {
    h.updateUser.mockRejectedValue(new Error('db down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await PATCH(patchRequest({ fullName: 'Casey Counselor' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
