// @vitest-environment node
/**
 * GET /api/member/coursera returns the caller's Coursera identity and launch
 * URL. Unsigned is 401 before SQL. The inner throw currently says
 * "Failed to load Coursera data" (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  userFindUnique: vi.fn(),
  getProgramBySlug: vi.fn(),
  getCourses: vi.fn(),
  getReadiness: vi.fn(),
  buildLaunchUrl: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/content/programs', () => ({
  getProgramBySlug: h.getProgramBySlug,
}));

vi.mock('@/lib/member/curriculumAssignment', () => ({
  getProgramCoursesForCurriculumVersion: h.getCourses,
}));

vi.mock('@/lib/coursera/config', () => ({
  getCourseraReadiness: h.getReadiness,
  buildCourseraLaunchUrl: h.buildLaunchUrl,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    user: { findUnique: h.userFindUnique },
  },
}));

const { GET } = await import('@/app/api/member/coursera/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const PROGRAM_SLUG = 'it-cyber-entry';
const LAUNCH_URL = `https://www.coursera.org/programs/wap?user=${USER_ID}&email=pat%40example.test`;

function getRequest() {
  return new Request('http://localhost/api/member/coursera');
}

describe('GET /api/member/coursera leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.userFindUnique.mockResolvedValue({
      enrolledProgram: PROGRAM_SLUG,
      fullName: 'Pat Rivera',
      courseEnrollments: [
        {
          id: 'enr-1',
          programSlug: PROGRAM_SLUG,
          curriculumVersion: 'legacy-v1',
          isPrimary: true,
          enrolledAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ],
      courseProgress: [{ programSlug: PROGRAM_SLUG, courseSlug: 'course-1' }],
    });
    h.getProgramBySlug.mockReturnValue({
      slug: PROGRAM_SLUG,
      title: 'IT Support',
      partner: 'IBM',
    });
    h.getCourses.mockReturnValue([{ slug: 'course-1' }, { slug: 'course-2' }]);
    h.getReadiness.mockReturnValue({
      platformUrl: 'https://www.coursera.org/programs/wap',
      canLaunch: true,
      canSync: true,
      canReceiveWebhooks: false,
      skillsetIds: ['skill-1', 'skill-2'],
    });
    h.buildLaunchUrl.mockReturnValue(LAUNCH_URL);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.userFindUnique).not.toHaveBeenCalled();
    expect(h.buildLaunchUrl).not.toHaveBeenCalled();
  });

  it('loads the caller userId and returns email PII plus the launch URL', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(h.userFindUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: expect.objectContaining({
        enrolledProgram: true,
        fullName: true,
        courseEnrollments: expect.any(Object),
        courseProgress: expect.any(Object),
      }),
    });
    expect(h.buildLaunchUrl).toHaveBeenCalledWith({
      programSlug: PROGRAM_SLUG,
      userId: USER_ID,
      email: 'pat@example.test',
    });
    expect(await res.json()).toEqual({
      learner: {
        externalUserId: USER_ID,
        email: 'pat@example.test',
        fullName: 'Pat Rivera',
      },
      program: {
        slug: PROGRAM_SLUG,
        title: 'IT Support',
        partner: 'IBM',
        curriculumVersion: 'legacy-v1',
        totalCourses: 2,
        completedCourses: 1,
      },
      coursera: {
        launchUrl: LAUNCH_URL,
        platformUrl: 'https://www.coursera.org/programs/wap',
        canLaunch: true,
        canSync: true,
        canReceiveWebhooks: false,
        skillsetCount: 2,
      },
    });
  });

  it('returns a null program without launching when the member has no enrollment', async () => {
    h.userFindUnique.mockResolvedValue({
      enrolledProgram: null,
      fullName: null,
      courseEnrollments: [],
      courseProgress: [],
    });
    h.buildLaunchUrl.mockReturnValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.program).toBeNull();
    expect(body.learner.email).toBe('pat@example.test');
    expect(h.buildLaunchUrl).toHaveBeenCalledWith({
      programSlug: null,
      userId: USER_ID,
      email: 'pat@example.test',
    });
  });

  it('currently returns Failed to load Coursera data when the user read throws', async () => {
    h.userFindUnique.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to load Coursera data' });
  });

  it('returns 500 when getUser throws', async () => {
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.userFindUnique).not.toHaveBeenCalled();
  });
});
