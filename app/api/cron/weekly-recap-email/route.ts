import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db/prisma';
import { sendAdminWeeklyRecapEmail } from '@/lib/email';
import { captureApiError } from '@/lib/observability/captureApiError';
import { logCronRun } from '@/lib/admin/logCronRun';
import { withCronLogging } from '@/lib/cron/withCronLogging';
import { setCronRecordsProcessed } from '@/lib/cron/cronExecution';
import { loadPersistedAtRiskScores, THRESHOLDS } from '@/lib/member/atRiskScoring';
import { ADMIN_WEEKLY_RECAP_JOB, adminWeeklyRecapPeriodKey } from '@/lib/cron/adminWeeklyRecapClaim';
import { Prisma } from '@prisma/client';

// WAP-177 fix 4: bound the function so a hung run is killed and swept to FAILED
// by data-cleanup instead of pinning a RUNNING row forever.
export const maxDuration = 300;

/**
 * Cron endpoint to send weekly admin recap email.
 * Runs Friday 4 PM CT (10 PM UTC: "0 22 * * 5").
 * Gathers: new applicants, placements, at-risk students, pending applications.
 * Protected with CRON_SECRET header.
 */
async function handle(_request: Request) {
  try {
  const now = new Date();
  const periodKey = adminWeeklyRecapPeriodKey(now);
  try {
    await prisma.cronSendMarker.create({
      data: { jobName: ADMIN_WEEKLY_RECAP_JOB, periodKey },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const skipped = { ok: true, skipped: true, reason: 'already_sent', periodKey, checkedAt: now.toISOString() };
      await logCronRun('cron_weekly_recap_email', skipped, 'ok');
      return NextResponse.json(skipped);
    }
    throw error;
  }
  const sevenDaysAgo = new Date(now);
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

  // New applicants this week (users created in last 7 days)
  const newApplicants = await prisma.user.count({
    where: {
      deletedAt: null,
      createdAt: { gte: sevenDaysAgo },
    },
  });

  // Placements this week
  const placements = await prisma.placementRecord.count({
    where: {
      placedAt: { gte: sevenDaysAgo },
    },
  });

  // At-risk students: the same saved critical alerts the Monday at-risk email
  // lists. Recent member events do not mean activity (our own emails and syncs
  // write them), so counting members without events always came out as 0.
  const atRiskStudents = (await loadPersistedAtRiskScores(THRESHOLDS.CRITICAL)).length;

  // Pending applications
  const pendingApplications = await prisma.application.count({
    where: { status: 'PENDING' },
  });

  const result = await sendAdminWeeklyRecapEmail({
    newApplicants,
    placements,
    atRiskStudents,
    pendingApplications,
  });
  if (!result.ok) {
    await prisma.cronSendMarker.delete({
      where: { jobName_periodKey: { jobName: ADMIN_WEEKLY_RECAP_JOB, periodKey } },
    }).catch(() => undefined);
  }

  const runResult = { ok: true, checkedAt: now.toISOString(), newApplicants, placements, atRiskStudents, pendingApplications, emailSent: result.ok };
  await setCronRecordsProcessed(newApplicants + placements + atRiskStudents + pendingApplications);
  await logCronRun('cron_weekly_recap_email', runResult, result.ok ? 'ok' : 'error');
  return NextResponse.json(runResult);
  } catch (err) {
    await prisma.cronSendMarker.delete({
      where: { jobName_periodKey: { jobName: ADMIN_WEEKLY_RECAP_JOB, periodKey: adminWeeklyRecapPeriodKey() } },
    }).catch(() => undefined);
    captureApiError(err, { route: 'cron/weekly-recap-email' });
    await logCronRun('cron_weekly_recap_email', { error: err instanceof Error ? err.message : 'unknown' }, 'error');
    return NextResponse.json({ error: 'Cron job failed' }, { status: 500 });
  }
}

export const GET = withCronLogging('cron_weekly_recap_email', handle);
export const POST = withCronLogging('cron_weekly_recap_email', handle);
