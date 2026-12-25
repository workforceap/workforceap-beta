import { NextResponse } from 'next/server';
import { withCronLogging } from '@/lib/cron/withCronLogging';
import { setCronRecordsProcessed } from '@/lib/cron/cronExecution';
import { logCronRun } from '@/lib/admin/logCronRun';
import { captureApiError } from '@/lib/observability/captureApiError';
import { runMessageSlaEscalation } from '@/lib/cron/messageSlaEscalation';

export const maxDuration = 300;
const JOB_NAME = 'cron_message_sla_escalation';

/**
 * GET/POST /api/cron/message-sla-escalation
 *
 * Every 4 hours (vercel.json: `12 *\/4 * * *`): escalates unanswered member
 * message threads aged >= 24h (counselor), >= 48h (+ org admin), and >= 72h
 * (+ super admin) with one batched digest notification per recipient per run.
 */
async function handle(_request: Request) {
  try {
    const result = await runMessageSlaEscalation();
    const totalEscalated = result.escalated24h + result.escalated48h + result.escalated72h;
    await setCronRecordsProcessed(totalEscalated);
    await logCronRun(JOB_NAME, result, result.ok ? 'ok' : 'error');
    return NextResponse.json(result, { status: result.ok ? 200 : 500 });
  } catch (err) {
    captureApiError(err, { route: 'cron/message-sla-escalation' });
    await logCronRun(
      JOB_NAME,
      { error: err instanceof Error ? err.message : 'unknown' },
      'error',
    );
    return NextResponse.json({ error: 'Cron failed' }, { status: 500 });
  }
}

export const GET = withCronLogging(JOB_NAME, handle);
export const POST = withCronLogging(JOB_NAME, handle);
