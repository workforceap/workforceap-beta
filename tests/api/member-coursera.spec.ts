// @vitest-environment node
/**
 * GET /api/member/coursera is caller-userId only and returns the member email
 * plus a Coursera launch URL. Unsigned is 401. A DB throw currently returns
 * 500 "Failed to load Coursera data" (pinned, inner catch) rather than the
 * outer "Internal server error".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findUnique: vi.fn(),
  getCourseraReadiness: vi.fn(),
  buildCourseraLaunchUrl: vi.fn(),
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

vi.mock('@/lib/coursera/config', () => ({
  getCourseraReadiness: h.getCourseraReadiness,
  buildCourseraLaunchUrl: h.buildCourseraLaunchUrl,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    user: { findUnique: h.findUnique },
  },
}));

const { GET } = await import('@/app/api/member/coursera/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const EMAIL = 'pat@example.test';

function getRequest() {
  return new Request('http://localhost/api/member/coursera');
}

describe('GET /api/member/coursera', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: EMAIL });
    h.findUnique.mockResolvedValue({
      enrolledProgram: null,
      fullName: 'Pat Example',
      courseEnrollments: [],
      courseProgress: [],
    });
    h.getCourseraReadiness.mockReturnValue({
      platformUrl: 'https://www.coursera.org',
      canLaunch: false,
      canSync: false,
      canReceiveWebhooks: false,
      skillsetIds: [],
    });
    h.buildCourseraLaunchUrl.mockReturnValue(null);
  });

  it('returns 401 without reading a user when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('loads the caller userId only and returns email plus launch URL fields', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: {
        enrolledProgram: true,
        fullName: true,
        courseEnrollments: {
          orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
          select: {
            id: true,
            programSlug: true,
            curriculumVersion: true,
            isPrimary: true,
            enrolledAt: true,
          },
        },
        courseProgress: {
          where: { status: 'COMPLETED' },
          select: { programSlug: true, courseSlug: true },
        },
      },
    });
    expect(h.buildCourseraLaunchUrl).toHaveBeenCalledWith({
      programSlug: null,
      userId: USER_ID,
      email: EMAIL,
    });
    expect(await res.json()).toEqual({
      learner: {
        externalUserId: USER_ID,
        email: EMAIL,
        fullName: 'Pat Example',
      },
      program: null,
      coursera: {
        launchUrl: 'https://www.coursera.org',
        platformUrl: 'https://www.coursera.org',
        canLaunch: false,
        canSync: false,
        canReceiveWebhooks: false,
        skillsetCount: 0,
      },
    });
  });

  it('returns 500 Failed to load Coursera data when the user lookup throws (pinned inner catch)', async () => {
    h.findUnique.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to load Coursera data' });
  });

  it('returns 500 Internal server error when getUser throws', async () => {
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
