import { beforeEach, describe, expect, it, vi } from 'vitest';

const after = vi.hoisted(() => vi.fn());
vi.mock('next/server', () => ({ after }));
vi.mock('@/lib/observability/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import { logger } from '@/lib/observability/logger';
import { runAfterResponse } from '@/lib/observability/runAfterResponse';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('runAfterResponse', () => {
  it('hands the work to the platform instead of starting it', async () => {
    const task = vi.fn(async () => {});
    runAfterResponse('test', task);
    expect(task).not.toHaveBeenCalled();
    await after.mock.calls[0][0]();
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('starts the work straight away outside a request', async () => {
    after.mockImplementationOnce(() => { throw new Error('`after` was called outside a request scope'); });
    const task = vi.fn(async () => {});
    runAfterResponse('test', task);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('logs a failure under its label and does not reject', async () => {
    runAfterResponse('login:member_logged_in', async () => { throw new Error('boom'); });
    await expect(after.mock.calls[0][0]()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith('after-response task failed', expect.objectContaining({ label: 'login:member_logged_in' }));
  });
});
