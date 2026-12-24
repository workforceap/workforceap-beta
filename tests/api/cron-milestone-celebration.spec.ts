import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  awardPoints: vi.fn(),
  sendCert: vi.fn(),
  settle: vi.fn(),
  persistEvent: vi.fn(),
  logCronRun: vi.fn(),
  setCronRecordsProcessed: vi.fn(),
  getProgramBySlug: vi.fn(),
  getProgramDisplayTitle: vi.fn(),
  loadValidatedProgramCourses: vi.fn(),
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      }),
  },
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    courseProgress: { findMany: mocks.findMany },
  },
}));

vi.mock('@/lib/email', () => ({
  sendCertCelebrationEmail: mocks.sendCert,
}));

vi.mock('@/lib/email/pacing', () => ({
  createBulkEmailCronPacer: () => ({
    run: <T>(operation: () => Promise<T>) => operation(),
    summary: () => ({ admitted: 0, skipped: 0 }),
  }),
}));

vi.mock('@/lib/admin/logCronRun', () => ({
  logCronRun: mocks.logCronRun,
}));

vi.mock('@/lib/cron/withCronLogging', () => ({
  withCronLogging: (_key: string, handler: (req: Request) => Promise<Response>) => handler,
}));

vi.mock('@/lib/cron/cronExecution', () => ({
  setCronRecordsProcessed: mocks.setCronRecordsProcessed,
}));

vi.mock('@/lib/member/points', () => ({
  awardPoints: mocks.awardPoints,
}));

vi.mock('@/lib/member/referrals', () => ({
  settlePendingReferralRewards: mocks.settle,
}));

vi.mock('@/lib/events/track', () => ({
  persistEvent: mocks.persistEvent,
}));

vi.mock('@/lib/content/programs', () => ({
  getProgramBySlug: mocks.getProgramBySlug,
  getProgramDisplayTitle: mocks.getProgramDisplayTitle,
}));

vi.mock('@/lib/coursera/programCourseList', () => ({
  loadValidatedProgramCourses: mocks.loadValidatedProgramCourses,
}));

import { GET } from '@/app/api/cron/milestone-celebration/route';
import { MILESTONE_CELEBRATION_PAGE_SIZE } from '@/lib/cron/milestoneCelebration';
import { prisma } from '@/lib/db/prisma';

const NOW = new Date('2026-11-01T10:00:00.000Z');

const CYBER_PROGRAM = {
  slug: 'cyber',
  title: 'Cybersecurity',
  courses: [{ slug: 'course-a', name: 'Intro to Cyber', estimatedHours: 10 }],
};

const NET_SEC_PROGRAM = {
  slug: 'comptia-network-and-security-professional-certificate',
  title: 'CompTIA Network+ & Security+ Professional Certificate',
  courses: [
    { slug: 'net-fundamentals', name: 'Networking Fundamentals', estimatedHours: 20 },
    { slug: 'net-operations', name: 'Network Operations', estimatedHours: 20 },
    { slug: 'sec-core', name: 'Security+ Core', estimatedHours: 20 },
  ],
};

function expectedYesterday(): Date {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(0, 0, 0, 0);
  return yesterday;
}

function completion(overrides: Record<string, unknown> = {}) {
  return {
    id: 'progress-1',
    userId: 'member-1',
    programSlug: 'cyber',
    courseSlug: 'course-a',
    completedAt: new Date('2026-10-31T15:00:00.000Z'),
    user: {
      email: 'member@example.com',
      fullName: 'Ada Lovelace',
      organizationId: 'org-1',
      courseEnrollments: [{ programSlug: 'cyber', curriculumVersion: 'v2' }],
    },
    ...overrides,
  };
}

function request() {
  return new Request('http://localhost/api/cron/milestone-celebration');
}

describe('GET /api/cron/milestone-celebration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
    mocks.findMany.mockResolvedValue([]);
    mocks.awardPoints.mockResolvedValue({ awarded: true, points: 25 });
    mocks.sendCert.mockResolvedValue({ ok: true });
    mocks.settle.mockResolvedValue({ scanned: 0, rewarded: 0, skipped: 0, errors: 0 });
    mocks.persistEvent.mockResolvedValue(undefined);
    mocks.getProgramBySlug.mockImplementation((slug: string) => {
      if (slug === 'cyber') return CYBER_PROGRAM;
      if (slug === NET_SEC_PROGRAM.slug) return NET_SEC_PROGRAM;
      if (slug === 'comptia-a-plus' || slug === 'comptia-a-professional-certificate') {
        return {
          slug: 'comptia-a-professional-certificate',
          title: 'CompTIA A+ Professional Certificate',
          courses: [
            { slug: 'core-1', name: 'Core 1', estimatedHours: 20 },
            { slug: 'core-2', name: 'Core 2', estimatedHours: 20 },
          ],
        };
      }
      return undefined;
    });
    mocks.getProgramDisplayTitle.mockImplementation((program: { title?: string } | string) =>
      typeof program === 'string' ? program : (program.title ?? 'unknown'),
    );
    mocks.loadValidatedProgramCourses.mockImplementation(
      async ({ programSlug }: { programSlug: string }) => {
        const program = mocks.getProgramBySlug(programSlug);
        return { courses: program?.courses ?? [] };
      },
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('scans completed progress since local midnight yesterday with org + enrollment curriculum context', async () => {
    await GET(request());

    expect(prisma.courseProgress.findMany).toHaveBeenCalledWith({
      where: {
        status: 'COMPLETED',
        completedAt: { gte: expectedYesterday() },
        user: { deletedAt: null },
      },
      orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        userId: true,
        programSlug: true,
        courseSlug: true,
        completedAt: true,
        user: {
          select: {
            email: true,
            fullName: true,
            organizationId: true,
            notificationsUpdates: true,
            courseEnrollments: { select: { programSlug: true, curriculumVersion: true } },
          },
        },
      },
      take: MILESTONE_CELEBRATION_PAGE_SIZE,
      skip: 0,
    });
  });

  it('gives a member who unsubscribed the points but no email', async () => {
    const finished = completion();
    mocks.findMany
      .mockResolvedValueOnce([{ ...finished, user: { ...finished.user, notificationsUpdates: false } }])
      .mockResolvedValueOnce([{ programSlug: 'cyber', courseSlug: 'course-a' }]);

    const json = await (await GET(request())).json();

    expect(json).toMatchObject({ sent: 0, pointsAwardedCount: 1 });
    expect(mocks.sendCert).not.toHaveBeenCalled();
  });

  it('pages past the first 100 in-window completions so a later full-program finish still gets +25', async () => {
    const overflowUserId = 'member-overflow';
    const fillers = Array.from({ length: MILESTONE_CELEBRATION_PAGE_SIZE }, (_, i) =>
      completion({
        id: `progress-fill-${i}`,
        userId: `member-fill-${i}`,
        programSlug: 'unknown-program',
        courseSlug: 'filler-course',
        user: {
          email: `fill-${i}@example.com`,
          fullName: `Filler ${i}`,
          organizationId: 'org-1',
          courseEnrollments: [],
        },
      }),
    );

    mocks.findMany.mockImplementation(async (args: { skip?: number; where?: { userId?: string; completedAt?: unknown } }) => {
      if (args.where?.userId === overflowUserId) {
        return [{ programSlug: 'cyber', courseSlug: 'course-a' }];
      }
      if (args.where?.completedAt) {
        if ((args.skip ?? 0) === 0) return fillers;
        if (args.skip === MILESTONE_CELEBRATION_PAGE_SIZE) {
          return [completion({ id: 'progress-overflow', userId: overflowUserId })];
        }
        return [];
      }
      return [];
    });

    const json = await (await GET(request())).json();

    expect(json).toMatchObject({
      sent: 1,
      total: MILESTONE_CELEBRATION_PAGE_SIZE + 1,
      pointsAwardedCount: 1,
    });
    expect(mocks.awardPoints).toHaveBeenCalledWith(
      overflowUserId,
      'certification_earned',
      'cyber',
      25,
      expect.objectContaining({ note: expect.stringContaining('Cybersecurity') }),
    );
    expect(mocks.sendCert).toHaveBeenCalledTimes(1);
    expect(prisma.courseProgress.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: MILESTONE_CELEBRATION_PAGE_SIZE, take: MILESTONE_CELEBRATION_PAGE_SIZE }),
    );
  });

  it('sends 0 full-program cert emails and awards 0 certification_earned points when only 1 of N courses is complete', async () => {
    mocks.findMany
      .mockResolvedValueOnce([
        completion({
          id: 'progress-net-1',
          programSlug: NET_SEC_PROGRAM.slug,
          courseSlug: 'net-fundamentals',
          user: {
            email: 'learner@example.com',
            fullName: 'Net Learner',
            organizationId: 'org-1',
            courseEnrollments: [
              { programSlug: NET_SEC_PROGRAM.slug, curriculumVersion: '2026-v1' },
            ],
          },
        }),
      ])
      .mockResolvedValueOnce([
        { programSlug: NET_SEC_PROGRAM.slug, courseSlug: 'net-fundamentals' },
      ]);

    const json = await (await GET(request())).json();

    expect(json).toMatchObject({ sent: 0, total: 1, pointsAwardedCount: 0 });
    expect(mocks.loadValidatedProgramCourses).toHaveBeenCalledWith({
      organizationId: 'org-1',
      programSlug: NET_SEC_PROGRAM.slug,
      checkB4BContents: false,
      curriculumVersion: '2026-v1',
    });
    expect(mocks.awardPoints).not.toHaveBeenCalled();
    expect(mocks.sendCert).not.toHaveBeenCalled();
    expect(mocks.persistEvent).not.toHaveBeenCalled();
  });

  it('sends 1 cert celebration email keyed on canonicalProgramSlug when all N courses are complete and deduplicates same-window completions', async () => {
    const latestCompletedAt = new Date('2026-10-31T18:30:00.000Z');
    const earlierCompletedAt = new Date('2026-10-31T12:00:00.000Z');

    mocks.findMany
      .mockResolvedValueOnce([
        completion({
          id: 'progress-core-2',
          userId: 'member-a',
          programSlug: 'comptia-a-professional-certificate',
          courseSlug: 'core-2',
          completedAt: latestCompletedAt,
          user: {
            email: 'ada@example.com',
            fullName: 'Ada Lovelace',
            organizationId: 'org-1',
            courseEnrollments: [
              { programSlug: 'comptia-a-plus', curriculumVersion: '2026-v1' },
            ],
          },
        }),
        completion({
          id: 'progress-core-1',
          userId: 'member-a',
          programSlug: 'comptia-a-plus',
          courseSlug: 'core-1',
          completedAt: earlierCompletedAt,
          user: {
            email: 'ada@example.com',
            fullName: 'Ada Lovelace',
            organizationId: 'org-1',
            courseEnrollments: [
              { programSlug: 'comptia-a-plus', curriculumVersion: '2026-v1' },
            ],
          },
        }),
      ])
      .mockResolvedValueOnce([
        { programSlug: 'comptia-a-plus', courseSlug: 'core-1' },
        { programSlug: 'comptia-a-professional-certificate', courseSlug: 'core-2' },
      ]);

    const json = await (await GET(request())).json();

    expect(json).toMatchObject({ sent: 1, total: 2, pointsAwardedCount: 1 });
    expect(mocks.loadValidatedProgramCourses).toHaveBeenCalledTimes(1);
    expect(mocks.awardPoints).toHaveBeenCalledExactlyOnceWith(
      'member-a',
      'certification_earned',
      'comptia-a-professional-certificate',
      25,
      { note: 'Program certificate celebration: CompTIA A+ Professional Certificate' },
    );
    expect(mocks.sendCert).toHaveBeenCalledExactlyOnceWith({
      to: 'ada@example.com',
      fullName: 'Ada Lovelace',
      certName: 'CompTIA A+ Professional Certificate',
      earnedAt: latestCompletedAt,
      pointsAwarded: 25,
      testimonial: null,
    });
    expect(mocks.persistEvent).toHaveBeenCalledExactlyOnceWith(
      {
        userId: 'member-a',
        eventName: 'certification_celebration_sent',
        entityType: 'program',
        entityId: 'comptia-a-professional-certificate',
        metadata: {
          programSlug: 'comptia-a-professional-certificate',
          programName: 'CompTIA A+ Professional Certificate',
          triggerCourseSlug: 'core-2',
          totalCourses: 2,
          pointsAwarded: 25,
        },
      },
      prisma,
    );
    expect(mocks.setCronRecordsProcessed).toHaveBeenCalledWith(1);
  });

  it('skips unknown/unmapped program slugs without inventing a full-program certificate email', async () => {
    mocks.findMany.mockResolvedValueOnce([
      completion({ programSlug: 'unknown-track', courseSlug: 'capstone' }),
    ]);

    const json = await (await GET(request())).json();

    expect(json).toMatchObject({ sent: 0, total: 1, pointsAwardedCount: 0 });
    expect(mocks.loadValidatedProgramCourses).not.toHaveBeenCalled();
    expect(mocks.awardPoints).not.toHaveBeenCalled();
    expect(mocks.sendCert).not.toHaveBeenCalled();
  });

  it('skips the celebration email when points were not freshly awarded', async () => {
    mocks.findMany
      .mockResolvedValueOnce([completion()])
      .mockResolvedValueOnce([{ programSlug: 'cyber', courseSlug: 'course-a' }]);
    mocks.awardPoints.mockResolvedValue({ awarded: false, points: 0 });

    const json = await (await GET(request())).json();

    expect(json).toMatchObject({ sent: 0, total: 1, pointsAwardedCount: 0 });
    expect(mocks.sendCert).not.toHaveBeenCalled();
    expect(mocks.persistEvent).not.toHaveBeenCalled();
    expect(mocks.setCronRecordsProcessed).toHaveBeenCalledWith(0);
  });

  it('treats a thrown award as not awarded and does not send', async () => {
    mocks.findMany
      .mockResolvedValueOnce([completion()])
      .mockResolvedValueOnce([{ programSlug: 'cyber', courseSlug: 'course-a' }]);
    mocks.awardPoints.mockRejectedValue(new Error('points down'));

    const json = await (await GET(request())).json();

    expect(json).toMatchObject({ sent: 0, total: 1, pointsAwardedCount: 0 });
    expect(mocks.sendCert).not.toHaveBeenCalled();
  });

  it('does not award points or email when the member has no address', async () => {
    mocks.findMany.mockResolvedValueOnce([
      completion({
        id: 'no-email',
        user: { email: '', fullName: 'No Mail', organizationId: 'org-1', courseEnrollments: [] },
      }),
      completion({ id: 'missing-user', user: null }),
    ]);

    const json = await (await GET(request())).json();

    expect(json).toMatchObject({ sent: 0, total: 2, pointsAwardedCount: 0 });
    expect(mocks.awardPoints).not.toHaveBeenCalled();
    expect(mocks.sendCert).not.toHaveBeenCalled();
  });

  it('awards once per (userId, canonicalProgramSlug) and emails only freshly awarded completions', async () => {
    mocks.findMany
      .mockResolvedValueOnce([
        completion({ id: 'already-celebrated', userId: 'member-1' }),
        completion({
          id: 'fresh-progress',
          userId: 'member-2',
          courseSlug: 'course-a',
          user: {
            email: 'second@example.com',
            fullName: 'Grace Hopper',
            organizationId: 'org-1',
            courseEnrollments: [],
          },
        }),
      ])
      .mockResolvedValueOnce([{ programSlug: 'cyber', courseSlug: 'course-a' }])
      .mockResolvedValueOnce([{ programSlug: 'cyber', courseSlug: 'course-a' }]);
    mocks.awardPoints
      .mockResolvedValueOnce({ awarded: false, points: 0 })
      .mockResolvedValueOnce({ awarded: true, points: 25 });

    const json = await (await GET(request())).json();

    expect(mocks.awardPoints).toHaveBeenNthCalledWith(
      1,
      'member-1',
      'certification_earned',
      'cyber',
      25,
      { note: 'Program certificate celebration: Cybersecurity' },
    );
    expect(mocks.awardPoints).toHaveBeenNthCalledWith(
      2,
      'member-2',
      'certification_earned',
      'cyber',
      25,
      { note: 'Program certificate celebration: Cybersecurity' },
    );
    expect(mocks.sendCert).toHaveBeenCalledTimes(1);
    expect(mocks.sendCert).toHaveBeenCalledWith({
      to: 'second@example.com',
      fullName: 'Grace Hopper',
      certName: 'Cybersecurity',
      earnedAt: expect.any(Date),
      pointsAwarded: 25,
      testimonial: null,
    });
    expect(mocks.persistEvent).toHaveBeenCalledTimes(1);
    expect(mocks.persistEvent).toHaveBeenCalledWith(
      {
        userId: 'member-2',
        eventName: 'certification_celebration_sent',
        entityType: 'program',
        entityId: 'cyber',
        metadata: {
          programSlug: 'cyber',
          programName: 'Cybersecurity',
          triggerCourseSlug: 'course-a',
          totalCourses: 1,
          pointsAwarded: 25,
        },
      },
      prisma,
    );
    expect(json).toMatchObject({ sent: 1, total: 2, pointsAwardedCount: 1 });
    expect(mocks.setCronRecordsProcessed).toHaveBeenCalledWith(1);
  });

  it('does not count a failed send or write the celebration event', async () => {
    mocks.findMany
      .mockResolvedValueOnce([completion()])
      .mockResolvedValueOnce([{ programSlug: 'cyber', courseSlug: 'course-a' }]);
    mocks.sendCert.mockResolvedValue({ ok: false, error: 'bounce' });

    const json = await (await GET(request())).json();

    expect(json).toMatchObject({ sent: 0, total: 1, pointsAwardedCount: 1 });
    expect(mocks.persistEvent).not.toHaveBeenCalled();
    expect(mocks.setCronRecordsProcessed).toHaveBeenCalledWith(0);
  });

  it('keeps the send count when persistEvent throws', async () => {
    mocks.findMany
      .mockResolvedValueOnce([completion()])
      .mockResolvedValueOnce([{ programSlug: 'cyber', courseSlug: 'course-a' }]);
    mocks.persistEvent.mockRejectedValue(new Error('audit down'));

    const json = await (await GET(request())).json();

    expect(json).toMatchObject({ sent: 1, total: 1, pointsAwardedCount: 1 });
    expect(mocks.setCronRecordsProcessed).toHaveBeenCalledWith(1);
  });

  it('captures referral settlement failure without failing the cron', async () => {
    mocks.settle.mockRejectedValue(new Error('referral store down'));

    const res = await GET(request());
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.referralSettlement).toEqual({ error: 'referral store down' });
    expect(mocks.logCronRun).toHaveBeenCalledWith(
      'cron_milestone_celebration',
      expect.objectContaining({
        sent: 0,
        total: 0,
        pointsAwardedCount: 0,
        referralSettlement: { error: 'referral store down' },
      }),
    );
  });
});
