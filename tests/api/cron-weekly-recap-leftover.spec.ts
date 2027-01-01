// @vitest-environment node
/**
 * GET /api/cron/weekly-recap leftover writes. Recipients currently stay
 * eligible until emailedAt is set (pinned). Success currently emails the
 * stored address and interpolates the stored name (pinned), then stamps
 * emailedAt. MEMBER_ONLY / opt-in / 500 stay in cron-weekly-recap.spec.ts;
 * Coursera training wins stay in weekly-recap-training.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findMany: vi.fn(),
  recapUpdate: vi.fn(),
  sendWeeklyRecapEmail: vi.fn(),
  generateWeeklyRecaps: vi.fn(),
  buildWeeklyRecapEmailSummary: vi.fn(),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function'
        ? (arg as (tx: unknown) => unknown)(prisma)
        : Promise.all(arg as unknown[]);
    }),
    user: { findMany: h.findMany },
    weeklyRecap: { update: h.recapUpdate },
  },
}));

vi.mock('@/lib/email', () => ({ sendWeeklyRecapEmail: h.sendWeeklyRecapEmail }));
vi.mock('@/lib/recap/buildWeeklyRecapEmailSummary', () => ({
  buildWeeklyRecapEmailSummary: h.buildWeeklyRecapEmailSummary,
}));
vi.mock('@/lib/recap/generate', () => ({ generateWeeklyRecaps: h.generateWeeklyRecaps }));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: vi.fn() }));
vi.mock('@/lib/admin/logCronRun', () => ({ logCronRun: vi.fn() }));
vi.mock('@/lib/cron/withCronLogging', () => ({
  withCronLogging: vi.fn((_key: string, handler: unknown) => handler),
}));
vi.mock('@/lib/cron/cronExecution', () => ({ setCronRecordsProcessed: vi.fn() }));
vi.mock('@/lib/email/pacing', () => ({
  createBulkEmailCronPacer: () => ({
    deadlineAtMs: Date.now() + 60_000,
    waitForSendSlot: async () => ({ ok: true }),
  }),
}));

const { GET } = await import('@/app/api/cron/weekly-recap/route');

describe('GET /api/cron/weekly-recap leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findMany.mockResolvedValue([
      { id: 'user-1', email: 'pat@example.test', fullName: 'Pat Rivera', enrolledProgram: 'cyber' },
    ]);
    h.generateWeeklyRecaps.mockResolvedValue([{ userId: 'user-1', recapData: { coursesCompleted: 1 } }]);
    h.buildWeeklyRecapEmailSummary.mockReturnValue('Recap summary text');
    h.sendWeeklyRecapEmail.mockResolvedValue({ ok: true });
    h.recapUpdate.mockResolvedValue({ id: 'recap-1' });
  });

  it('currently keeps a generated-but-unsent recap eligible (emailedAt not null)', async () => {
    await GET(new Request('http://localhost/api/cron/weekly-recap'));
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          weeklyRecaps: {
            none: {
              weekStartDate: { gte: expect.any(Date) },
              emailedAt: { not: null },
            },
          },
        }),
      }),
    );
  });

  it('emails the stored address, currently interpolates the stored name, and stamps emailedAt', async () => {
    const res = await GET(new Request('http://localhost/api/cron/weekly-recap'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sent: 1, failed: 0, total: 1 });
    expect(h.sendWeeklyRecapEmail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        to: 'pat@example.test',
        fullName: 'Pat Rivera',
        recapSummary: 'Recap summary text',
      }),
    );
    expect(h.recapUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: { userId_weekStartDate: expect.objectContaining({ userId: 'user-1' }) },
        data: { emailedAt: expect.any(Date) },
      }),
    );
  });
});
