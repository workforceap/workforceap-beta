import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MEMBER_ONLY_WHERE } from '@/lib/admin/memberOnlyWhere';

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
    $transaction: vi.fn(async (arg: any) => { const { prisma } = await import('@/lib/db/prisma'); return typeof arg === 'function' ? arg(prisma) : Promise.all(arg); }),
    memberEvent: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({}) },
    user: { findMany: vi.fn() },
    // Shared 7-day nudge cooldown (lib/cron/nudgeThrottle.ts): empty log ⇒
    // every candidate stays eligible, matching these tests' expectations.
    memberNudgeLog: {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({}),
    },
  },
}));

vi.mock('@/lib/member/trueInactivityClassifier', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/member/trueInactivityClassifier')>(),
  classifyMemberTrueInactivity: vi.fn(async () => ({ verdict: 'true_inactivity' })),
}));

vi.mock('@/lib/email', () => ({
  sendInactiveNudgeEmail: vi.fn(),
}));

// Nudges now also fan out in-app/push alongside email — keep it inert here.
vi.mock('@/lib/notifications/create', () => ({
  createNotification: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/observability/captureApiError', () => ({ captureApiResponseError: vi.fn(),
  captureApiError: vi.fn(),
}));

vi.mock('@/lib/admin/logCronRun', () => ({
  logCronRun: vi.fn(),
}));

vi.mock('@/lib/cron/withCronLogging', () => ({
  withCronLogging: vi.fn((_key, handler) => handler),
}));

vi.mock('@/lib/cron/cronExecution', () => ({
  setCronRecordsProcessed: vi.fn(),
}));

import { classifyMemberTrueInactivity } from '@/lib/member/trueInactivityClassifier';
import { GET } from '@/app/api/cron/inactive-nudge/route';
import { GET as inactivityGet } from '@/app/api/cron/inactivity-nudge/route';
import { prisma } from '@/lib/db/prisma';
import { sendInactiveNudgeEmail } from '@/lib/email';
import { logCronRun } from '@/lib/admin/logCronRun';
import { setCronRecordsProcessed } from '@/lib/cron/cronExecution';
import { CRON_NUDGE_CANDIDATE_CAP } from '@/lib/cron/cronCaps';
import { createNotification } from '@/lib/notifications/create';
import { captureApiError } from '@/lib/observability/captureApiError';

describe('GET /api/cron/inactive-nudge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([['inactive-nudge', GET], ['inactivity-nudge', inactivityGet]] as const)(
    '%s suppresses live Coursera activity and unverified progress without sending or logging a nudge',
    async (name, route) => {
      vi.mocked(prisma.user.findMany).mockResolvedValue([
        { id: 'active', organizationId: 'org-1', email: 'active@example.invalid' },
        { id: 'unverified', organizationId: 'org-2', email: 'unverified@example.invalid' },
      ] as never);
      vi.mocked(classifyMemberTrueInactivity)
        .mockResolvedValueOnce({ verdict: 'making_progress' } as never)
        .mockResolvedValueOnce({ verdict: 'sync_unverified' } as never);
      const response = await route(new Request(`http://localhost/api/cron/${name}`) as never);
      expect(response.status).toBe(200);
      expect((await response.json()).verificationSkips).toMatchObject({ making_progress: 1, sync_unverified: 1 });
      expect(classifyMemberTrueInactivity).toHaveBeenCalledWith('active', expect.objectContaining({ organizationId: 'org-1', skipCache: true }));
      expect(classifyMemberTrueInactivity).toHaveBeenCalledWith('unverified', expect.objectContaining({ organizationId: 'org-2', skipCache: true }));
      expect(sendInactiveNudgeEmail).not.toHaveBeenCalled();
      expect(createNotification).not.toHaveBeenCalled();
      expect(prisma.memberNudgeLog.create).not.toHaveBeenCalled();
    },
  );

  it.each([['inactive-nudge', GET], ['inactivity-nudge', inactivityGet]] as const)(
    '%s honors a counselor decision that arrived while checking live activity',
    async (name, route) => {
      vi.mocked(prisma.user.findMany).mockResolvedValue([{ id: 'queued', organizationId: 'org-1' }] as never);
      vi.mocked(prisma.memberEvent.findFirst).mockResolvedValueOnce({ id: 'decision' } as never);
      await route(new Request(`http://localhost/api/cron/${name}`) as never);
      expect(prisma.memberEvent.findFirst).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ userId: 'queued', entityType: 'hitl_outreach', createdAt: { gte: expect.any(Date) } }),
      }));
      expect(sendInactiveNudgeEmail).not.toHaveBeenCalled();
      expect(prisma.memberNudgeLog.create).not.toHaveBeenCalled();
    },
  );

  it('sends nudges to inactive eligible members and excludes recently active', async () => {
    (prisma.user.findMany as any).mockResolvedValue([
      { id: 'inactive-1', email: 'a@example.com', fullName: 'A' },
      { id: 'inactive-2', email: 'b@example.com', fullName: 'B' },
    ]);
    (sendInactiveNudgeEmail as any).mockResolvedValue({ ok: true });

    const res = await GET(new Request('http://localhost/api/cron/inactive-nudge'));
    const json = await res.json();

    expect(json.ok).toBe(true);
    expect(json.candidateCount).toBe(2);
    expect(json.eligibleCount).toBe(2);
    expect(json.inactiveEmailsSent).toBe(2);
    expect(sendInactiveNudgeEmail).toHaveBeenCalledTimes(2);

    const findManyArgs = (prisma.user.findMany as any).mock.calls[0][0];
    expect(findManyArgs.where.notificationsReminders).toBe(true);
    expect(findManyArgs.where.OR).toEqual([
      { courseraEnrollmentApproved: true },
      { enrolledProgram: null, courseEnrollments: { none: {} } },
    ]);
    const cutoff = findManyArgs.where.AND[1].memberEvents.none.createdAt.gte;
    expect(Math.round((Date.now() - cutoff.getTime()) / 86_400_000)).toBe(14);
    expect(findManyArgs.where.deletedAt).toBeNull();
    // Re-engagement mail is for members only (not staff/partner/employer or
    // role-less accounts), by the one member definition (WAP-182 item 3) —
    // a bare `user_roles` member row is the baseline every account carries.
    expect(findManyArgs.where).toMatchObject(MEMBER_ONLY_WHERE);
    expect(findManyArgs.where.AND).toEqual([
      { memberEvents: { none: { entityType: 'hitl_outreach', createdAt: { gte: expect.any(Date) } } } },
      {
        memberEvents: {
          none: {
            createdAt: { gte: expect.any(Date) },
            eventName: { notIn: expect.any(Array) },
          },
        },
      },
      { OR: [{ lastLoginAt: null }, { lastLoginAt: { lt: expect.any(Date) } }] },
      { OR: [{ assessmentCompletedAt: null }, { assessmentCompletedAt: { lt: expect.any(Date) } }] },
      { aiToolResults: { none: { createdAt: { gte: expect.any(Date) } } } },
      {
        courseProgress: {
          none: {
            OR: [
              { lastActivityAt: { gte: expect.any(Date) } },
              { completedAt: { gte: expect.any(Date) } },
            ],
          },
        },
      },
      {
        courseraCourseProgress: {
          none: {
            OR: [
              { lastActivityTime: { gte: expect.any(Date) } },
              { completionTime: { gte: expect.any(Date) } },
            ],
          },
        },
      },
      {
        courseraBadgeProgress: {
          none: {
            OR: [
              { lastActivityTime: { gte: expect.any(Date) } },
              { badgeCompletionTime: { gte: expect.any(Date) } },
            ],
          },
        },
      },
      {
        memberEvents: {
          none: {
            eventName: 'inactive_nudge_sent',
            createdAt: { gte: expect.any(Date) },
          },
        },
      },
    ]);
    expect(findManyArgs.take).toBe(CRON_NUDGE_CANDIDATE_CAP);
    expect(prisma.memberEvent.create).toHaveBeenCalledTimes(2);
    // Weekly cadence: the unread nudge is refreshed, never stacked (608 of 620
    // nudge rows were same-title duplicates before this).
    expect(createNotification).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(createNotification).mock.calls) {
      expect(call[0]).toMatchObject({ type: 'nudge', dedupeUnread: true, notifyOperator: false });
    }
  });

  it('counts only successful sends', async () => {
    (prisma.user.findMany as any).mockResolvedValue([
      { id: '1', email: 'a@x.com', fullName: 'A' },
      { id: '2', email: 'b@x.com', fullName: 'B' },
      { id: '3', email: 'c@x.com', fullName: 'C' },
    ]);
    (sendInactiveNudgeEmail as any)
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: 'bounce' })
      .mockResolvedValueOnce({ ok: true });

    const res = await GET(new Request('http://localhost/api/cron/inactive-nudge'));
    const json = await res.json();
    expect(json.inactiveEmailsSent).toBe(2);
    expect(setCronRecordsProcessed).toHaveBeenCalledWith(2);
  });

  it('continues when sendInactiveNudgeEmail throws', async () => {
    (prisma.user.findMany as any).mockResolvedValue([
      { id: '1', email: 'a@x.com', fullName: 'A' },
      { id: '2', email: 'b@x.com', fullName: 'B' },
    ]);
    (sendInactiveNudgeEmail as any)
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ ok: true });

    const res = await GET(new Request('http://localhost/api/cron/inactive-nudge'));
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.inactiveEmailsSent).toBe(1);
  });

  it('logs run results', async () => {
    (prisma.user.findMany as any).mockResolvedValue([]);

    await GET(new Request('http://localhost/api/cron/inactive-nudge'));
    expect(logCronRun).toHaveBeenCalledWith(
      'cron_inactive_nudge',
      expect.objectContaining({ ok: true, inactiveEmailsSent: 0 }),
    );
  });
});


describe('inactivity email acceptance', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('does not consume the cooldown or report a send when the email provider rejects', async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValue([{ id: 'member', email: 'member@example.com', fullName: 'Member' }] as never);
    vi.mocked(sendInactiveNudgeEmail).mockResolvedValue({ ok: false, error: 'Provider unavailable' });
    const response = await inactivityGet(new Request('http://localhost/api/cron/inactivity-nudge') as never);
    const result = await response.json();
    expect(result.sent).toBe(0);
    expect(result.failed).toBe(1);
    expect(prisma.memberNudgeLog.create).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
    expect(response.status).toBe(503);
  });

  it('reports fixture suppression as skipped without cooldown, notification, failure, or 503', async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { id: 'fixture', email: 'fixture@example.com', fullName: 'Fixture' },
    ] as never);
    vi.mocked(sendInactiveNudgeEmail).mockResolvedValue({
      ok: false,
      skipped: true,
      error: 'fixture_recipient',
    });

    const response = await inactivityGet(new Request('http://localhost/api/cron/inactivity-nudge') as never);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, sent: 0, skipped: 1, failed: 0, total: 1 });
    expect(prisma.memberNudgeLog.create).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
    expect(setCronRecordsProcessed).toHaveBeenCalledWith(0);
  });

  it('retains accepted sends while reporting a partial provider failure', async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { id: 'accepted', email: 'accepted@example.com', fullName: 'Accepted' },
      { id: 'rejected', email: 'rejected@example.com', fullName: 'Rejected' },
    ] as never);
    vi.mocked(sendInactiveNudgeEmail)
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: 'Provider unavailable' });
    const response = await inactivityGet(new Request('http://localhost/api/cron/inactivity-nudge') as never);
    expect(await response.json()).toMatchObject({ ok: false, sent: 1, failed: 1, total: 2 });
    expect(response.status).toBe(503);
    expect(prisma.memberNudgeLog.create).toHaveBeenCalledExactlyOnceWith({
      data: { userId: 'accepted', tier: 'yellow', kind: 'inactivity' },
    });
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'accepted', type: 'nudge', dedupeUnread: true }),
    );
    expect(setCronRecordsProcessed).toHaveBeenCalledWith(1);
  });

  it('returns success when every eligible email is accepted', async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { id: 'member', email: 'member@example.com', fullName: 'Member' },
    ] as never);
    vi.mocked(sendInactiveNudgeEmail).mockResolvedValue({ ok: true });
    const response = await inactivityGet(new Request('http://localhost/api/cron/inactivity-nudge') as never);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, sent: 1, failed: 0, total: 1 });
    expect(prisma.memberNudgeLog.create).toHaveBeenCalledTimes(1);
  });

  it('selects enrolled members inactive for 14 calendar days, oldest enrollment first', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-20T12:00:00Z'));
    try {
      vi.mocked(prisma.user.findMany).mockResolvedValue([] as never);

      await inactivityGet(new Request('http://localhost/api/cron/inactivity-nudge') as never);

      const cutoff = new Date('2026-09-06T12:00:00.000Z');
      expect(prisma.user.findMany).toHaveBeenCalledWith({
        where: {
          deletedAt: null,
          OR: [
            { courseEnrollments: { some: {} } },
            { enrolledProgram: { not: null } },
          ],
          notificationsReminders: true,
          courseraEnrollmentApproved: true,
          ...MEMBER_ONLY_WHERE,
          AND: [
            { memberEvents: { none: { entityType: 'hitl_outreach', createdAt: { gte: expect.any(Date) } } } },
            {
              memberEvents: {
                none: {
                  createdAt: { gte: cutoff },
                  eventName: { notIn: expect.any(Array) },
                },
              },
            },
            { OR: [{ lastLoginAt: null }, { lastLoginAt: { lt: cutoff } }] },
            { OR: [{ assessmentCompletedAt: null }, { assessmentCompletedAt: { lt: cutoff } }] },
            { aiToolResults: { none: { createdAt: { gte: cutoff } } } },
            {
              courseProgress: {
                none: {
                  OR: [
                    { lastActivityAt: { gte: cutoff } },
                    { completedAt: { gte: cutoff } },
                  ],
                },
              },
            },
            {
              courseraCourseProgress: {
                none: {
                  OR: [
                    { lastActivityTime: { gte: cutoff } },
                    { completionTime: { gte: cutoff } },
                  ],
                },
              },
            },
            {
              courseraBadgeProgress: {
                none: {
                  OR: [
                    { lastActivityTime: { gte: cutoff } },
                    { badgeCompletionTime: { gte: cutoff } },
                  ],
                },
              },
            },
          ],
        },
        select: { id: true, organizationId: true, email: true, fullName: true, enrolledProgram: true, enrolledAt: true },
        take: CRON_NUDGE_CANDIDATE_CAP,
        orderBy: { enrolledAt: 'asc' },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('captures a thrown send, continues the rest of the run, and answers 503 when any send failed', async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValue([
      { id: 'boom', email: 'boom@example.com', fullName: 'Boom' },
      { id: 'ok', email: 'ok@example.com', fullName: 'Ok' },
    ] as never);
    vi.mocked(sendInactiveNudgeEmail)
      .mockRejectedValueOnce(new Error('provider exploded'))
      .mockResolvedValueOnce({ ok: true });

    const response = await inactivityGet(new Request('http://localhost/api/cron/inactivity-nudge') as never);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ ok: false, sent: 1, failed: 1, skipped: 0, total: 2 });
    expect(captureApiError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'provider exploded' }),
      expect.objectContaining({ route: 'cron/inactivity-nudge', extra: { userId: 'boom' } }),
    );
    expect(prisma.memberNudgeLog.create).toHaveBeenCalledExactlyOnceWith({
      data: { userId: 'ok', tier: 'yellow', kind: 'inactivity' },
    });
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(logCronRun).toHaveBeenCalledWith(
      'cron_inactivity_nudge',
      expect.objectContaining({ ok: false, sent: 1, failed: 1 }),
      'error',
    );
  });
});
