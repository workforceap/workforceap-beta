// @vitest-environment node
/**
 * GET /api/leader/chapters/[id] returns member PII for the caller's own
 * chapter. Unsigned is 401. Lookup is organizationId + leaderId + id; a
 * foreign chapter 404s without leaking that it exists.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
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

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn(async (_orgId: string, fn: (db: { chapter: { findFirst: typeof h.findFirst } }) => unknown) =>
    fn({ chapter: { findFirst: h.findFirst } }),
  ),
}));

const { GET } = await import('@/app/api/leader/chapters/[id]/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440010';
const CHAPTER_ID = '550e8400-e29b-41d4-a716-446655440020';
const MEMBER_EMAIL = 'member@example.test';
const CHAPTER = {
  id: CHAPTER_ID,
  organizationId: ORG_ID,
  leaderId: USER_ID,
  members: [
    {
      user: {
        id: '550e8400-e29b-41d4-a716-446655440030',
        fullName: 'Pat Rivera',
        email: MEMBER_EMAIL,
        enrolledProgram: 'cybersecurity',
        assessmentCompleted: true,
        interviewEligible: true,
        placementRecord: { placedAt: new Date('2026-11-01T00:00:00.000Z'), employerName: 'Acme Clinic' },
      },
    },
  ],
  meetings: [],
  curriculumItems: [],
};

function request(id = CHAPTER_ID) {
  return new Request(`http://localhost/api/leader/chapters/${id}`);
}

function params(id = CHAPTER_ID) {
  return { params: Promise.resolve({ id }) };
}

describe('GET /api/leader/chapters/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'leader@example.test' });
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue(CHAPTER);
  });

  it('returns 401 before org lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(request() as never, params());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('looks up organizationId + leaderId + id and returns member PII', async () => {
    const res = await GET(request() as never, params());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(CHAPTER_ID);
    expect(body.members[0].user.email).toBe(MEMBER_EMAIL);
    expect(body.members[0].user.placementRecord.employerName).toBe('Acme Clinic');
    expect(h.getActorOrganizationId).toHaveBeenCalledWith(USER_ID);
    expect(h.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: CHAPTER_ID, organizationId: ORG_ID, leaderId: USER_ID },
      }),
    );
  });

  it('returns 404 without leaking a foreign chapter', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await GET(request() as never, params());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Chapter not found or not authorized' });
    expect(h.findFirst).toHaveBeenCalled();
  });

  it('returns 500 when the org lookup throws', async () => {
    h.getActorOrganizationId.mockRejectedValue(new Error('org down'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await GET(request() as never, params());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.findFirst).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
