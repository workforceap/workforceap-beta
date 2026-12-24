import { after } from 'next/server';

import { logger } from '@/lib/observability/logger';

/**
 * Run follow-up work once the response has been sent, and keep the function
 * alive until it finishes.
 *
 * A promise that is started and not awaited (`void trackEvent(...)`) is not
 * enough on Vercel: the function can be frozen as soon as the response goes
 * out, and the write then fails or lands minutes later inside an unrelated
 * request. `after()` tells the platform to wait for it.
 *
 * The task never affects the caller: a failure is logged under `label`.
 * Outside a request (scripts, unit tests) `after()` is unavailable, so the
 * task simply starts straight away.
 */
export function runAfterResponse(label: string, task: () => Promise<unknown>): void {
  const run = async () => {
    try {
      await task();
    } catch (err) {
      logger.error('after-response task failed', { label, err });
    }
  };
  try {
    after(run);
  } catch {
    void run();
  }
}
