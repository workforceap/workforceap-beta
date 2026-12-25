// @vitest-environment node
/** The Sunday recap, from database rows to the email text a member reads. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const none = () => vi.fn(async (): Promise<unknown[]> => []);
  return {
    users: none(), sessions: none(), courseProgress: none(), coursera: none(), none,
  };
});
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: { findMany: h.users },
    goal: { findMany: h.none() },
    jobApplication: { findMany: h.none() },
    aIToolResult: { findMany: h.none() },
    resourceProgress: { findMany: h.none() },
    pathwayStepProgress: { findMany: h.none() },
    userCertification: { findMany: h.none() },
    mentorSession: { findMany: h.sessions },
    job: { findMany: h.none() },
    memberPoints: { findMany: h.none() },
    pointsTransaction: { groupBy: h.none() },
    courseProgress: { findMany: h.courseProgress },
    courseraCourseProgress: { findMany: h.coursera },
    weeklyRecap: { upsert: vi.fn(async () => ({ id: 'recap-1' })) },
  },
}));
vi.mock('@/lib/events/track', () => ({ trackEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/readiness/score', () => ({
  computeReadinessScore: vi.fn(), sumReadinessPoints: vi.fn(), getScoreBreakdowns: vi.fn(async () => new Map()),
}));

import { buildWeeklyRecapEmailSummary } from '@/lib/recap/buildWeeklyRecapEmailSummary';
import { generateWeeklyRecaps } from '@/lib/recap/generate';

const WEEK_START = new Date('2026-12-21T00:00:00.000Z');
const TUESDAY = new Date('2026-12-22T15:00:00.000Z');
const member = (id: string) => ({ id, email: `${id}@example.org`, fullName: 'Pat Rivera', enrolledProgram: 'cyber' });

async function recapEmails(...ids: string[]) {
  h.users.mockResolvedValue(ids.map((id) => ({ id, organizationId: 'org-1', enrolledProgram: 'cyber', courseEnrollments: [] })));
  const recaps = await generateWeeklyRecaps(ids.map(member), WEEK_START);
  return Object.fromEntries(recaps.map((r) => [r.userId, buildWeeklyRecapEmailSummary(r.recapData as never)]));
}

beforeEach(() => vi.clearAllMocks());

describe('weekly recap email', () => {
  it('credits a member who only studied on Coursera, and nobody else', async () => {
    h.coursera.mockResolvedValue([
      { userId: 'studied', courseraCourseId: 'c1', lastActivityTime: TUESDAY, completionTime: null },
      { userId: 'studied', courseraCourseId: 'c2', lastActivityTime: TUESDAY, completionTime: TUESDAY },
    ]);

    const emails = await recapEmails('studied', 'quiet');

    expect(emails.studied).toContain('Finished a training course');
    expect(emails.studied).toContain('Training courses worked on: 2 (1 finished)');
    expect(emails.studied).not.toMatch(/fresh start/i);
    expect(emails.quiet).toMatch(/fresh start/i);
    expect(emails.quiet).not.toContain('Training courses');
  });

  it('shows each member their own sessions, however busy someone else is', async () => {
    const session = (memberId: string, day: number, topic: string) => ({
      memberId, scheduledAt: new Date(Date.UTC(2027, 0, day)), topic,
    });
    const all = [
      ...Array.from({ length: 6 }, (_, i) => session('busy', i + 1, `Busy ${i + 1}`)),
      session('other', 20, 'Mock interview'),
    ];
    h.sessions.mockImplementation((async ({ take }: { take: number }) => all.slice(0, take)) as never);

    const emails = await recapEmails('busy', 'other');

    expect(emails.other).toContain('Mock interview');
    expect(emails.busy.match(/Busy \d/g)).toHaveLength(5);
  });
});
