import { NextResponse } from 'next/server';

import { logCronRun } from '@/lib/admin/logCronRun';
import { captureNightlyLearningHours } from '@/lib/coursera/learningHoursNightly.server';
import { redactedError, safeErrorText } from '@/lib/coursera/redactEmails';
import { setCronRecordsProcessed } from '@/lib/cron/cronExecution';
import { withCronLogging } from '@/lib/cron/withCronLogging';
import { captureApiError } from '@/lib/observability/captureApiError';

export const maxDuration = 300;

const WORKFLOW_KEY = 'cron_coursera_hours_snapshot';

/**
 * GET /api/cron/coursera-hours-snapshot
 *
 * Nightly: record each member's cumulative Coursera learning hours for the
 * Central-time day into `coursera_learning_hours_snapshots`. Members only:
 * learners who match no member are counted, not stored, and no email is
 * stored, logged or returned. Daily study
 * minutes for the student sign-in timesheet are the difference between
 * consecutive days. Runs at 04:45 UTC, which is 22:45 CST / 23:45 CDT. The
 * start time of the run dates every reading in it, so a normal run lands on the
 * Central day it describes; in summer that is only 15 minutes before midnight,
 * and a start delayed past midnight is dated the next day and shows up as
 * `gapDays` in `dailyCourseraMinutes`. Read-only toward Coursera; sends no email.
 * Secured with `Authorization: Bearer ${CRON_SECRET}` via withCronLogging.
 */
async function handle(_request: Request) {
  try {
    // The read budget leaves room under maxDuration for matching members and the write.
    const result = await captureNightlyLearningHours({ budgetMs: 200_000 });
    await setCronRecordsProcessed(result.snapshotsWritten);
    // Nothing written although there were member readings to write is a failed
    // run, not a quiet one. Some but not all written is reported and stays 200.
    // A program that could not be read also fails the run: its members have no
    // reading for the day. Writes upsert per member, course and day, so a rerun is safe.
    const wroteNothing = result.readingsToWrite > 0 && result.snapshotsWritten === 0;
    const wroteSome = result.snapshotsWritten > 0 && result.snapshotsWritten < result.readingsToWrite;
    const failed = wroteNothing || result.programErrors > 0;
    if (wroteNothing || wroteSome) {
      captureApiError(
        new Error(
          wroteNothing
            ? 'Coursera hours snapshot wrote none of its readings'
            : 'Coursera hours snapshot wrote fewer readings than it had',
        ),
        {
          route: 'cron/coursera-hours-snapshot',
          extra: { readingsToWrite: result.readingsToWrite, snapshotsWritten: result.snapshotsWritten },
        },
      );
    }
    if (result.programErrors > 0) {
      captureApiError(new Error('Coursera hours snapshot had program fetch failures'), {
        route: 'cron/coursera-hours-snapshot',
        extra: { programs: result.programs, programErrors: result.programErrors },
      });
    }
    // A partial read still writes what it got, but it must not pass silently:
    // some members' readings for the day are missing.
    if (result.programsTruncated > 0 || result.programListTruncated) {
      captureApiError(new Error('Coursera hours snapshot stopped at a page limit'), {
        route: 'cron/coursera-hours-snapshot',
        extra: {
          programs: result.programs,
          programsTruncated: result.programsTruncated,
          programListTruncated: result.programListTruncated,
        },
      });
    }
    if (result.stoppedForTime) {
      captureApiError(new Error('Coursera hours snapshot stopped for time'), {
        route: 'cron/coursera-hours-snapshot',
        extra: { programs: result.programs, rowsScanned: result.rowsScanned },
      });
    }
    await logCronRun(WORKFLOW_KEY, result, failed ? 'error' : 'ok');
    return NextResponse.json(result, { status: failed ? 500 : 200 });
  } catch (err) {
    // A Coursera or database error can echo a learner's email: redact before it leaves.
    captureApiError(redactedError(err), { route: 'cron/coursera-hours-snapshot' });
    await logCronRun(
      WORKFLOW_KEY,
      { error: err instanceof Error ? safeErrorText(err) : 'unknown' },
      'error',
    );
    return NextResponse.json({ error: 'Cron failed' }, { status: 500 });
  }
}

export const GET = withCronLogging(WORKFLOW_KEY, handle);
