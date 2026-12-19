import { NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/server';
import { requireAdmin } from '@/lib/auth/roles';
import { prisma } from '@/lib/db/prisma';
import { loadCronEnabledStates } from '@/lib/cron/isCronEnabled';
import { CRON_REGISTRY } from '@/lib/admin/cronRegistry';

import { withApiGuc } from '@/lib/db/withRequestGuc';
export const GET = withApiGuc(async () => {
  try {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try { await requireAdmin(user.id); } catch {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  // Load the 5 most recent workflow diagnostics PER cron key so high-frequency
  // hourly jobs never starve weekly/monthly jobs out of the dashboard.
  const cronKeys = CRON_REGISTRY.map(c => c.workflowKey);
  type DiagRow = {
    id: string;
    workflow: string;
    status: string;
    summary: string | null;
    createdAt: Date;
    metadata: unknown;
  };
  const recentDiags = await prisma.$transaction((tx) =>
    tx.$queryRaw<DiagRow[]>`
      SELECT id, workflow, status, summary, created_at AS "createdAt", metadata
      FROM (
        SELECT
          id,
          workflow,
          status,
          summary,
          created_at,
          metadata,
          ROW_NUMBER() OVER (PARTITION BY workflow ORDER BY created_at DESC) AS rn
        FROM workflow_diagnostics
        WHERE workflow = ANY(${cronKeys}::text[])
      ) ranked
      WHERE rn <= 5
      ORDER BY created_at DESC
    `,
  );

  const enabledStates = await loadCronEnabledStates(cronKeys);

  // Build a map: workflowKey → recent runs
  const runsByKey = new Map<string, typeof recentDiags>();
  for (const d of recentDiags) {
    const list = runsByKey.get(d.workflow) ?? [];
    list.push(d);
    runsByKey.set(d.workflow, list);
  }

  const enriched = CRON_REGISTRY.map(cron => {
    const runs = runsByKey.get(cron.workflowKey) ?? [];
    const last = runs[0] ?? null;
    const meta = last?.metadata as Record<string, unknown> | null;
    const enabled = enabledStates.get(cron.workflowKey)!;

    return {
      ...cron,
      enabled,
      lastRunAt: last?.createdAt?.toISOString() ?? null,
      lastRunStatus: last?.status ?? null,
      lastRunSummary: last?.summary ?? null,
      lastRunMeta: meta,
      recentRuns: runs.slice(0, 5).map(r => ({
        id: r.id,
        status: r.status,
        summary: r.summary,
        createdAt: r.createdAt.toISOString(),
        meta: r.metadata,
      })),
    };
  });

  return NextResponse.json({ crons: enriched });

  } catch (error) {
    console.error('/admin/email-crons error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});

