import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  captureNightlyLearningHours: vi.fn(),
  captureApiError: vi.fn(),
  logCronRun: vi.fn(),
  setCronRecordsProcessed: vi.fn(),
}));

vi.mock('@/lib/coursera/learningHoursNightly.server', () => ({
  captureNightlyLearningHours: mocks.captureNightlyLearningHours,
}));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: mocks.captureApiError }));
vi.mock('@/lib/admin/logCronRun', () => ({ logCronRun: mocks.logCronRun }));
vi.mock('@/lib/cron/cronExecution', () => ({ setCronRecordsProcessed: mocks.setCronRecordsProcessed }));
// Auth and run tracking are covered by withCronLogging's own specs; call the handler directly.
vi.mock('@/lib/cron/withCronLogging', () => ({
  withCronLogging: (_key: string, handler: (request: Request) => Promise<Response>) => handler,
}));

import { GET } from '@/app/api/cron/coursera-hours-snapshot/route';

const CLEAN = {
  programs: 3,
  programErrors: 0,
  programsTruncated: 0,
  programListTruncated: false,
  rowsScanned: 10,
  snapshotsWritten: 8,
  skippedNoHours: 1,
  skippedNoIdentity: 0,
  unmatchedLearners: 1,
  readingsToWrite: 8,
  stoppedForTime: false,
};

async function run(result: typeof CLEAN) {
  mocks.captureNightlyLearningHours.mockResolvedValue(result);
  const response = await (GET as unknown as (r: Request) => Promise<Response>)(new Request('http://localhost/x'));
  return { response, body: await response.json() };
}

const reportedMessages = () =>
  mocks.captureApiError.mock.calls.map(([err]) => (err as Error).message);

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe('GET /api/cron/coursera-hours-snapshot', () => {
  it('reports nothing for a complete run and returns the counts', async () => {
    const { response, body } = await run(CLEAN);
    expect(response.status).toBe(200);
    expect(body).toEqual(CLEAN);
    expect(mocks.captureApiError).not.toHaveBeenCalled();
    expect(mocks.logCronRun).toHaveBeenCalledWith('cron_coursera_hours_snapshot', CLEAN, 'ok');
  });

  it('sends program errors to captureApiError and answers 500', async () => {
    const { response } = await run({ ...CLEAN, programErrors: 1 });
    expect(response.status).toBe(500);
    expect(reportedMessages()).toEqual(['Coursera hours snapshot had program fetch failures']);
  });

  it('sends a truncated program to captureApiError and still answers 200', async () => {
    const { response } = await run({ ...CLEAN, programsTruncated: 2 });
    expect(response.status).toBe(200);
    expect(reportedMessages()).toEqual(['Coursera hours snapshot stopped at a page limit']);
    expect(mocks.captureApiError.mock.calls[0][1]).toMatchObject({
      route: 'cron/coursera-hours-snapshot',
      extra: { programsTruncated: 2, programListTruncated: false },
    });
  });

  it('sends a truncated program list to captureApiError', async () => {
    await run({ ...CLEAN, programListTruncated: true });
    expect(reportedMessages()).toEqual(['Coursera hours snapshot stopped at a page limit']);
  });

  it('sends a time stop to captureApiError', async () => {
    const { response } = await run({ ...CLEAN, stoppedForTime: true });
    expect(response.status).toBe(200);
    expect(reportedMessages()).toEqual(['Coursera hours snapshot stopped for time']);
  });

  it('answers 500 when every program failed', async () => {
    const { response } = await run({ ...CLEAN, programErrors: 3 });
    expect(response.status).toBe(500);
  });

  it('reads with a 200 s budget so matching members and the write fit inside 300 s', async () => {
    await run(CLEAN);
    expect(mocks.captureNightlyLearningHours).toHaveBeenCalledWith({ budgetMs: 200_000 });
  });

  it('treats readings to write with none written as a failed run: captureApiError, error log, 500', async () => {
    const result = { ...CLEAN, snapshotsWritten: 0 };
    const { response } = await run(result);
    expect(response.status).toBe(500);
    expect(reportedMessages()).toEqual(['Coursera hours snapshot wrote none of its readings']);
    expect(mocks.logCronRun).toHaveBeenCalledWith('cron_coursera_hours_snapshot', result, 'error');
  });

  it('reports a partial write and keeps 200', async () => {
    const result = { ...CLEAN, snapshotsWritten: 5 };
    const { response } = await run(result);
    expect(response.status).toBe(200);
    expect(reportedMessages()).toEqual(['Coursera hours snapshot wrote fewer readings than it had']);
    expect(mocks.logCronRun).toHaveBeenCalledWith('cron_coursera_hours_snapshot', result, 'ok');
  });

  it('is quiet when there was nothing to write', async () => {
    const { response } = await run({ ...CLEAN, readingsToWrite: 0, snapshotsWritten: 0, unmatchedLearners: 4 });
    expect(response.status).toBe(200);
    expect(mocks.captureApiError).not.toHaveBeenCalled();
  });

  it('redacts a learner email from an error before it reaches captureApiError or the cron log', async () => {
    mocks.captureNightlyLearningHours.mockRejectedValue(
      Object.assign(new Error('Coursera 403 for ada@example.com'), {
        stack: 'Error: Coursera 403 for ada@example.com\n    at x',
      }),
    );
    const response = await (GET as unknown as (r: Request) => Promise<Response>)(new Request('http://localhost/x'));
    expect(response.status).toBe(500);
    const [sent] = mocks.captureApiError.mock.calls[0] as [Error];
    expect(sent.message).toBe('Coursera 403 for [email]');
    expect(`${sent.message}${sent.stack}`).not.toContain('@');
    expect(JSON.stringify(mocks.logCronRun.mock.calls)).not.toContain('@');
    expect(JSON.stringify(await response.json())).not.toContain('@');
  });
});
