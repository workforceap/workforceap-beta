import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  createNotification: vi.fn(async () => ({})),
  persistEvent: vi.fn(async () => undefined),
  captureApiError: vi.fn(),
  logCronRun: vi.fn(async () => undefined),
  setCronRecordsProcessed: vi.fn(async () => undefined),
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
    $queryRaw: vi.fn(async () => []),
    memberEvent: { findMany: vi.fn(async () => []) },
    counselor: { findMany: vi.fn(async () => []) },
    user: { findMany: vi.fn(async () => []) },
  },
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  crossTenantOK: (fn: () => unknown) => fn(),
}));

vi.mock('@/lib/notifications/create', () => ({
  createNotification: mocks.createNotification,
}));

vi.mock('@/lib/events/track', () => ({
  persistEvent: mocks.persistEvent,
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: mocks.captureApiError,
}));

vi.mock('@/lib/admin/logCronRun', () => ({
  logCronRun: mocks.logCronRun,
}));

vi.mock('@/lib/cron/cronExecution', () => ({
  setCronRecordsProcessed: mocks.setCronRecordsProcessed,
}));

vi.mock('@/lib/cron/withCronLogging', () => ({
  withCronLogging: (_key: string, handler: (req: Request) => Promise<Response>) => handler,
}));

import { prisma } from '@/lib/db/prisma';
import {
  classifySlaTier,
  runMessageSlaEscalation,
} from '@/lib/cron/messageSlaEscalation';
import { GET } from '@/app/api/cron/message-sla-escalation/route';

const NOW = new Date('2026-12-19T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * HOUR);

describe('classifySlaTier', () => {
  it('classifies 24h, 48h, and 72h thresholds accurately', () => {
    expect(classifySlaTier(23 * HOUR)).toBeNull();
    expect(classifySlaTier(24 * HOUR)).toBe('24h');
    expect(classifySlaTier(47 * HOUR)).toBe('24h');
    expect(classifySlaTier(48 * HOUR)).toBe('48h');
    expect(classifySlaTier(71 * HOUR)).toBe('48h');
    expect(classifySlaTier(72 * HOUR)).toBe('72h');
  });
});

describe('runMessageSlaEscalation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.memberEvent.findMany).mockResolvedValue([]);
    vi.mocked(prisma.counselor.findMany).mockResolvedValue([
      { userId: 'wap-counselor', user: { organizationId: 'org-1' } },
    ] as never);
    vi.mocked(prisma.user.findMany)
      .mockResolvedValueOnce([{ id: 'org-admin', organizationId: 'org-1' }] as never)
      .mockResolvedValueOnce([{ id: 'super-admin' }] as never);
  });

  it('returns empty counts cleanly when no threads are overdue', async () => {
    vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([]);
    const res = await runMessageSlaEscalation(NOW);
    expect(res).toMatchObject({
      ok: true,
      scannedBreached: 0,
      escalated24h: 0,
      escalated48h: 0,
      escalated72h: 0,
      notificationsSent: 0,
    });
    expect(mocks.createNotification).not.toHaveBeenCalled();
  });

  it('batches 24h, 48h, and 72h escalations into one digest notification per recipient', async () => {
    vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
      {
        thread_id: 't-24',
        member_id: 'm-24',
        organization_id: 'org-1',
        member_name: 'Member 24',
        member_email: 'm24@example.org',
        member_last_msg_at: hoursAgo(26),
        counselor_user_id: 'c-1',
      },
      {
        thread_id: 't-48',
        member_id: 'm-48',
        organization_id: 'org-1',
        member_name: 'Member 48',
        member_email: 'm48@example.org',
        member_last_msg_at: hoursAgo(50),
        counselor_user_id: 'c-1',
      },
      {
        thread_id: 't-72',
        member_id: 'm-72',
        organization_id: 'org-1',
        member_name: 'Member 72',
        member_email: 'm72@example.org',
        member_last_msg_at: hoursAgo(80),
        counselor_user_id: null, // unassigned → routes to wap-counselor
      },
    ]);

    const res = await runMessageSlaEscalation(NOW);
    expect(res.ok).toBe(true);
    expect(res.escalated24h).toBe(1);
    expect(res.escalated48h).toBe(1);
    expect(res.escalated72h).toBe(1);
    // Recipients: c-1 (t-24, t-48), wap-counselor (t-72 unassigned), org-admin (t-48, t-72), super-admin (t-72)
    expect(res.notificationsSent).toBe(4);
    expect(mocks.createNotification).toHaveBeenCalledTimes(4);
    expect(mocks.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'c-1',
      dedupeUnread: true,
      title: '2 member messages awaiting reply',
    }));
    expect(mocks.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'org-admin',
      dedupeUnread: true,
      title: '2 member messages awaiting reply',
      data: expect.objectContaining({ link: '/admin/messages' }),
    }));
    expect(mocks.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'super-admin',
      dedupeUnread: true,
      title: '1 member message awaiting reply',
    }));
    expect(mocks.persistEvent).toHaveBeenCalledTimes(3);
  });

  it('skips threads already escalated for the same tier within 24h cooldown', async () => {
    vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
      {
        thread_id: 't-48',
        member_id: 'm-48',
        organization_id: 'org-1',
        member_name: 'Member 48',
        member_email: 'm48@example.org',
        member_last_msg_at: hoursAgo(50),
        counselor_user_id: 'c-1',
      },
    ]);
    vi.mocked(prisma.memberEvent.findMany).mockResolvedValueOnce([
      { entityId: 't-48', metadata: { tier: '48h' } },
    ] as never);

    const res = await runMessageSlaEscalation(NOW);
    expect(res.skippedCooldown).toBe(1);
    expect(res.escalated48h).toBe(0);
    expect(mocks.createNotification).not.toHaveBeenCalled();
  });

  it('route GET returns 200 and logs cron run', async () => {
    vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([]);
    const response = await GET(new Request('http://localhost/api/cron/message-sla-escalation'));
    expect(response.status).toBe(200);
    expect(mocks.logCronRun).toHaveBeenCalledWith(
      'cron_message_sla_escalation',
      expect.objectContaining({ ok: true, scannedBreached: 0 }),
      'ok',
    );
  });
});
