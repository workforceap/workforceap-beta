// @vitest-environment node
/**
 * GET/PUT /api/member/pre-screening/draft are caller-userId only and hold
 * phone/address. GET hides the draft once a response exists. PUT requires the
 * assessment, refuses a second submit, and maps workforceAssistance yes/no.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  userFindUnique: vi.fn(),
  responseFindUnique: vi.fn(),
  draftFindUnique: vi.fn(),
  draftUpsert: vi.fn(),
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

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    user: { findUnique: h.userFindUnique },
    preScreeningResponse: { findUnique: h.responseFindUnique },
    preScreeningDraft: { findUnique: h.draftFindUnique, upsert: h.draftUpsert },
  },
}));

const { GET, PUT } = await import('@/app/api/member/pre-screening/draft/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const DRAFT = {
  id: 'draft-1',
  userId: USER_ID,
  phone: '5125550100',
  address: '100 Example Street, Austin, TX',
};

function getRequest() {
  return new Request('http://localhost/api/member/pre-screening/draft');
}

function putRequest(body?: unknown) {
  return new Request('http://localhost/api/member/pre-screening/draft', {
    method: 'PUT',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('GET /api/member/pre-screening/draft', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.responseFindUnique.mockResolvedValue(null);
    h.draftFindUnique.mockResolvedValue(DRAFT);
  });

  it('returns 401 without reading a draft when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.responseFindUnique).not.toHaveBeenCalled();
    expect(h.draftFindUnique).not.toHaveBeenCalled();
  });

  it('returns draft:null without reading the draft once a response exists', async () => {
    h.responseFindUnique.mockResolvedValue({ id: 'response-1' });
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ draft: null });
    expect(h.responseFindUnique).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      select: { id: true },
    });
    expect(h.draftFindUnique).not.toHaveBeenCalled();
  });

  it('returns the caller userId draft when no response exists', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(h.draftFindUnique).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(await res.json()).toEqual({ draft: DRAFT });
  });

  it('returns 500 when the response lookup throws', async () => {
    h.responseFindUnique.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('PUT /api/member/pre-screening/draft', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.userFindUnique.mockResolvedValue({ assessmentCompleted: true });
    h.responseFindUnique.mockResolvedValue(null);
    h.draftUpsert.mockResolvedValue(DRAFT);
  });

  it('returns 401 without writing when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await PUT(putRequest({ phone: '5125550100' }));
    expect(res.status).toBe(401);
    expect(h.userFindUnique).not.toHaveBeenCalled();
    expect(h.draftUpsert).not.toHaveBeenCalled();
  });

  it('returns 404 when the caller user row is missing', async () => {
    h.userFindUnique.mockResolvedValue(null);
    const res = await PUT(putRequest({ phone: '5125550100' }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'User not found' });
    expect(h.draftUpsert).not.toHaveBeenCalled();
  });

  it('returns 400 before parse when the assessment is incomplete', async () => {
    h.userFindUnique.mockResolvedValue({ assessmentCompleted: false });
    const res = await PUT(putRequest({ phone: '5125550100' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Complete your assessment first.' });
    expect(h.responseFindUnique).not.toHaveBeenCalled();
    expect(h.draftUpsert).not.toHaveBeenCalled();
  });

  it('returns 400 without writing when a response already exists', async () => {
    h.responseFindUnique.mockResolvedValue({ id: 'response-1' });
    const res = await PUT(putRequest({ phone: '5125550100' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Pre-screening already submitted.' });
    expect(h.draftUpsert).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without writing', async () => {
    const res = await PUT(putRequest('{'));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.draftUpsert).not.toHaveBeenCalled();
  });

  it('returns 400 for an unknown workforceAssistance value without writing', async () => {
    const res = await PUT(putRequest({ workforceAssistance: 'maybe' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBeTruthy();
    expect(h.draftUpsert).not.toHaveBeenCalled();
  });

  it('upserts phone/address on the caller userId and maps workforceAssistance yes to true', async () => {
    const res = await PUT(
      putRequest({
        phone: '5125550100',
        address: '100 Example Street, Austin, TX',
        workforceAssistance: 'yes',
        employmentStatus: 'Student',
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.userFindUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: { assessmentCompleted: true },
    });
    expect(h.draftUpsert).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      create: {
        userId: USER_ID,
        employmentStatus: 'Student',
        primaryGoal: null,
        weeklyHours: null,
        barrier: null,
        hearAbout: null,
        hearAboutOther: null,
        workforceAssistance: true,
        phone: '5125550100',
        address: '100 Example Street, Austin, TX',
      },
      update: {
        employmentStatus: 'Student',
        workforceAssistance: true,
        phone: '5125550100',
        address: '100 Example Street, Austin, TX',
      },
    });
  });

  it('maps workforceAssistance no to false; blank phone is stored on create and null on update (pinned)', async () => {
    const res = await PUT(putRequest({ workforceAssistance: 'no', phone: '' }));
    expect(res.status).toBe(200);
    expect(h.draftUpsert).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      create: {
        userId: USER_ID,
        employmentStatus: null,
        primaryGoal: null,
        weeklyHours: null,
        barrier: null,
        hearAbout: null,
        hearAboutOther: null,
        workforceAssistance: false,
        phone: '',
        address: null,
      },
      update: {
        workforceAssistance: false,
        phone: null,
      },
    });
  });

  it('returns 500 when upsert throws', async () => {
    h.draftUpsert.mockRejectedValue(new Error('db down'));
    const res = await PUT(putRequest({ phone: '5125550100' }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
