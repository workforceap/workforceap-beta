import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db/prisma';
import {
  calculateAllAtRiskScores,
  persistAtRiskAlert,
  THRESHOLDS,
} from '@/lib/member/atRiskScoring';
import {
  MEMBER_REPORTED_FACTOR_NAMES,
  hasMemberReportedFactor,
} from '@/lib/member/counselorEscalation';
import { logCronRun } from '@/lib/admin/logCronRun';
import { authorizeCronRequest } from '@/lib/cron/authorizeCronRequest';
import { withCronLogging } from '@/lib/cron/withCronLogging';
import { setCronRecordsProcessed } from '@/lib/cron/cronExecution';

export const runtime = 'nodejs';
export const maxDuration = 300;

/**
 * Nightly at-risk check — THE at-risk scorer (WAP-30 / TODO-006).
 *
 * Scores every active member, persists MEDIUM+ scores to `AtRiskAlert` — the
 * single risk source the admin command center, counselor command center,
 * at-risk dashboard and the weekly counselor alert all read — and resolves
 * alerts for members no longer at risk, except member-reported escalations
 * (see MEMBER_REPORTED_FACTOR_NAMES), which stay until staff close them. Sends no email: the one at-risk email
 * is the weekly `/api/cron/at-risk-alerts`, which reads these rows.
 *
 * Vercel Cron uses GET — both GET and POST are supported.
 */
async function handle(request: Request) {
  const unauthorized = authorizeCronRequest(request);
  if (unauthorized) return unauthorized;

  const startTime = Date.now();
  const { scores, unscoredUserIds } = await calculateAllAtRiskScores();

  const criticalCount = scores.filter((s) => s.score >= THRESHOLDS.CRITICAL).length;
  const highRiskBucket = scores.filter((s) => s.score >= THRESHOLDS.HIGH);
  const highCount = highRiskBucket.filter((s) => s.score < THRESHOLDS.CRITICAL).length;
  const mediumCount = scores.filter(
    (s) => s.score >= THRESHOLDS.MEDIUM && s.score < THRESHOLDS.HIGH,
  ).length;

  const atRiskScores = scores.filter((s) => s.score >= THRESHOLDS.MEDIUM);
  for (const score of atRiskScores) {
    await persistAtRiskAlert(score);
  }

  // Members who left the population (placed, no program) resolve here too. The
  // ones this run could not score keep their alerts.
  const keepAlertUserIds = [...new Set([...atRiskScores.map((s) => s.userId), ...unscoredUserIds])];

  // Member-reported escalations (First 90 Days trouble, placement-survey job
  // loss) are never auto-resolved: a counselor must see them and staff close
  // them. They are excluded IN THE QUERY so preserved rows cannot fill the
  // take:100 batch and starve real stale alerts, then re-checked per row.
  const resolveFilter = {
    status: { in: ['open', 'acknowledged'] },
    userId: { notIn: keepAlertUserIds },
    NOT: {
      OR: MEMBER_REPORTED_FACTOR_NAMES.map((name) => ({
        factors: { array_contains: [{ name }] },
      })),
    },
    // Only rows untouched since this run began: a later acknowledge, escalation
    // or member-reported factor bumps updatedAt, so the write skips that row.
    updatedAt: { lt: new Date(startTime) },
  };
  const staleCandidates = await prisma.atRiskAlert.findMany({
    where: resolveFilter,
    select: { id: true, factors: true },
    take: 100,
  });
  const staleAlerts = staleCandidates.filter((a) => !hasMemberReportedFactor(a.factors));

  let alertsResolved = 0;
  if (staleAlerts.length > 0) {
    const result = await prisma.atRiskAlert.updateMany({
      where: {
        ...resolveFilter,
        id: { in: staleAlerts.map((a) => a.id) },
      },
      data: {
        status: 'resolved',
        resolvedAt: new Date(),
      },
    });
    alertsResolved = result.count;
  }

  const durationMs = Date.now() - startTime;
  const runResult = {
    success: true,
    scored: scores.length,
    unscored: unscoredUserIds.length,
    critical: criticalCount,
    high: highCount,
    medium: mediumCount,
    alertsCreated: atRiskScores.length,
    alertsResolved,
    durationMs,
  };
  await setCronRecordsProcessed(runResult.alertsCreated);
  await logCronRun('cron_at_risk_check', runResult, 'ok');
  return NextResponse.json(runResult);
}

export const GET = withCronLogging('cron_at_risk_check', handle);
export const POST = withCronLogging('cron_at_risk_check', handle);
