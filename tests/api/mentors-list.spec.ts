// @vitest-environment node
/**
 * GET /api/mentors is unsigned and unscoped: it lists approved mentors
 * (name, employer, bio, LinkedIn) with no auth and no organization filter.
 * take is clamped to 50; skip is floored at 0; a non-positive or
 * non-numeric take falls back to 24 (never a negative Prisma take).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findMany: vi.fn(),
  count: vi.fn(),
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

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    mentor: { findMany: h.findMany, count: h.count },
  },
}));

const { GET } = await import('@/app/api/mentors/route');

const MENTOR = {
  id: 'mentor-1',
  fullName: 'Pat Mentor',
  title: 'Help desk lead',
  company: 'Acme Clinic',
  industry: 'Healthcare IT',
  bio: 'I coach new help-desk hires.',
  availableHours: 4,
  linkedinUrl: 'https://linkedin.com/in/pat-mentor',
};

function getRequest(query = '') {
  return new Request(`http://localhost/api/mentors${query}`);
}

describe('GET /api/mentors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findMany.mockResolvedValue([MENTOR]);
    h.count.mockResolvedValue(1);
  });

  it('lists approved active mentors without an auth or organization predicate', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mentors: [MENTOR], total: 1 });
    const where = { isActive: true, approvedAt: { not: null } };
    expect(h.findMany).toHaveBeenCalledWith({
      where,
      orderBy: { approvedAt: 'desc' },
      take: 24,
      skip: 0,
      select: {
        id: true,
        fullName: true,
        title: true,
        company: true,
        industry: true,
        bio: true,
        availableHours: true,
        linkedinUrl: true,
      },
    });
    expect(h.count).toHaveBeenCalledWith({ where });
  });

  it('filters by industry and clamps take to 50', async () => {
    const res = await GET(getRequest('?industry=Healthcare%20IT&take=200&skip=3') as never);
    expect(res.status).toBe(200);
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { isActive: true, approvedAt: { not: null }, industry: 'Healthcare IT' },
        take: 50,
        skip: 3,
      }),
    );
  });

  it.each(['-5', '0', 'abc'])('floors skip at 0 and never forwards a non-positive take (take=%s → 24)', async (take: string) => {
    const res = await GET(getRequest(`?take=${take}&skip=-2`) as never);
    expect(res.status).toBe(200);
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 24,
        skip: 0,
      }),
    );
  });

  it('returns 500 when listing throws', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
