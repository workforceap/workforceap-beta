import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
    user: { count: vi.fn() },
    placementRecord: { count: vi.fn() },
    application: { count: vi.fn() },
    cronSendMarker: { create: vi.fn(), delete: vi.fn() },
  },
}));

vi.mock('@/lib/email', () => ({
  sendAdminWeeklyRecapEmail: vi.fn(),
}));

vi.mock('@/lib/member/atRiskScoring', () => ({
  loadPersistedAtRiskScores: vi.fn(),
  THRESHOLDS: { CRITICAL: 70 },
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: vi.fn(),
  captureApiResponseError: vi.fn(),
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

import { GET } from '@/app/api/cron/weekly-recap-email/route';
import { prisma } from '@/lib/db/prisma';
import { sendAdminWeeklyRecapEmail } from '@/lib/email';
import { loadPersistedAtRiskScores } from '@/lib/member/atRiskScoring';
import { captureApiError } from '@/lib/observability/captureApiError';
import { logCronRun } from '@/lib/admin/logCronRun';
import { setCronRecordsProcessed } from '@/lib/cron/cronExecution';

const NOW = new Date('2026-11-02T10:00:00.000Z');
const request = () => new Request('http://localhost/api/cron/weekly-recap-email');

function daysAgo(from: Date, days: number): Date {
  const next = new Date(from);
  next.setDate(next.getDate() - days);
  return next;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  vi.mocked(prisma.user.count).mockResolvedValue(3);
  vi.mocked(loadPersistedAtRiskScores).mockResolvedValue([{}, {}] as never);
  vi.mocked(prisma.placementRecord.count).mockResolvedValue(1);
  vi.mocked(prisma.application.count).mockResolvedValue(4);
  vi.mocked(sendAdminWeeklyRecapEmail).mockResolvedValue({ ok: true });
  vi.mocked(prisma.cronSendMarker.create).mockResolvedValue({} as never);
  vi.mocked(prisma.cronSendMarker.delete).mockResolvedValue({} as never);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/cron/weekly-recap-email', () => {
  it('counts live new applicants and the critical members the at-risk email lists', async () => {
    const res = await GET(request());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      newApplicants: 3,
      placements: 1,
      atRiskStudents: 2,
      pendingApplications: 4,
      emailSent: true,
    });

    expect(prisma.user.count).toHaveBeenCalledExactlyOnceWith({
      where: { deletedAt: null, createdAt: { gte: daysAgo(NOW, 7) } },
    });
    expect(loadPersistedAtRiskScores).toHaveBeenCalledExactlyOnceWith(70);

    expect(prisma.placementRecord.count).toHaveBeenCalledWith({
      where: { placedAt: { gte: daysAgo(NOW, 7) } },
    });
    expect(prisma.application.count).toHaveBeenCalledWith({
      where: { status: 'PENDING' },
    });

    expect(sendAdminWeeklyRecapEmail).toHaveBeenCalledExactlyOnceWith({
      newApplicants: 3,
      placements: 1,
      atRiskStudents: 2,
      pendingApplications: 4,
    });
    expect(setCronRecordsProcessed).toHaveBeenCalledWith(10);
    expect(logCronRun).toHaveBeenCalledWith(
      'cron_weekly_recap_email',
      expect.objectContaining({ emailSent: true, newApplicants: 3, atRiskStudents: 2 }),
      'ok',
    );
  });

  it('logs error when the recap send fails without treating the cron as thrown', async () => {
    vi.mocked(sendAdminWeeklyRecapEmail).mockResolvedValue({ ok: false, error: 'Send failed' });

    const res = await GET(request());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: true, emailSent: false });
    expect(logCronRun).toHaveBeenCalledWith(
      'cron_weekly_recap_email',
      expect.objectContaining({ emailSent: false }),
      'error',
    );
    expect(captureApiError).not.toHaveBeenCalled();
  });

  it('skips a second send for the same Friday', async () => {
    const { Prisma } = await import('@prisma/client');
    vi.mocked(prisma.cronSendMarker.create).mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );

    const res = await GET(request());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ ok: true, skipped: true, reason: 'already_sent' });
    expect(sendAdminWeeklyRecapEmail).not.toHaveBeenCalled();
  });

  it('keeps the marker when something fails after the email was accepted', async () => {
    vi.mocked(setCronRecordsProcessed).mockRejectedValueOnce(new Error('log store down'));
    const res = await GET(request());
    expect(res.status).toBe(500);
    expect(sendAdminWeeklyRecapEmail).toHaveBeenCalledTimes(1);
    expect(prisma.cronSendMarker.delete).not.toHaveBeenCalled();
  });

  it('does not release a marker it never claimed', async () => {
    vi.mocked(prisma.cronSendMarker.create).mockRejectedValue(new Error('db down'));
    const res = await GET(request());
    expect(res.status).toBe(500);
    expect(prisma.cronSendMarker.delete).not.toHaveBeenCalled();
  });

  it('answers 500 and logs error when a count query throws', async () => {
    vi.mocked(prisma.user.count).mockRejectedValueOnce(new Error('users unavailable'));

    const res = await GET(request());
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body).toEqual({ error: 'Cron job failed' });
    expect(sendAdminWeeklyRecapEmail).not.toHaveBeenCalled();
    expect(setCronRecordsProcessed).not.toHaveBeenCalled();
    expect(captureApiError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: 'users unavailable' }),
      { route: 'cron/weekly-recap-email' },
    );
    expect(logCronRun).toHaveBeenCalledWith(
      'cron_weekly_recap_email',
      { error: 'users unavailable' },
      'error',
    );
  });
});
