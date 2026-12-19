'use client';

import { useMemo, useState, type ReactNode } from 'react';
import { Card } from '@astryxdesign/core/Card';
import { Token, type TokenColor } from '@astryxdesign/core/Token';
import {
  DesignSurface,
  PageOpener,
  KpiStrip,
  DataTable,
  type Column,
  type KpiItem,
} from '@/components/portal/kit';
import { EmailCronRowActions } from './EmailCronRowActions';

/**
 * Email & cron management — automated email/workflow jobs rendered as a dense
 * roster. Sibling of the CronsMonitorKit "crons" view, but sourced from the
 * static CRON_REGISTRY joined with the latest WorkflowDiagnostic run per job.
 * Target route: /admin/email-crons
 *
 * One row per registered cron. Columns: Email job · Schedule · Last run ·
 * Status. Status folds the registry `enabled` flag and the latest run status
 * onto an Astryx Token (Success=green, Failed=red, Disabled=gray,
 * Pending=blue). All aggregation happens in the page loader and lands here
 * as plain data. DataTable mobile="cards" so the wide table stacks instead
 * of squishing. With `manageable`, each row gets Enable/Disable, Dry run and
 * Send now (EmailCronRowActions), which used to live only on ?ui=legacy
 * (WAP-193).
 */

/**
 * Display status mapped from the underlying job state.
 * `Failed` (not `Retrying`) — WorkflowDiagnostic has no retry/attempt
 * tracking, so an errored run has no evidence a retry is actually happening.
 */
export type EmailCronDisplayStatus =
  | 'Success'
  | 'Warning'
  | 'Failed'
  | 'Disabled'
  | 'Pending';

export interface EmailCronRow {
  id: string;
  /** Job display name. */
  job: string;
  /** Human schedule caption (e.g. "Sunday 6PM UTC"). */
  schedule: string;
  /** Relative last-run caption (e.g. "3h ago") or "—" when never run. */
  lastRun: string;
  status: EmailCronDisplayStatus;
  /** Registry enabled flag (drives the Enable/Disable action). */
  enabled?: boolean;
  /** Optional concise last-run diagnostic summary (e.g. "no_skillsets_configured"). */
  lastSummary?: string;
  /** Optional job category label for quick operator scanning. */
  category?: string;
}

/** Decoupled AI provider health snapshot (no direct import of lib/ai/**). */
export interface AIProviderHealthRow {
  provider: string;
  configured: boolean;
  circuitState: 'closed' | 'open' | 'half-open' | 'unavailable';
  lastErrorSummary?: string | null;
}

export interface EmailCronsKitProps {
  jobs: EmailCronRow[];
  /** Total registered email/cron jobs (KPI). */
  totalJobs: number;
  /** Jobs currently enabled (KPI). */
  enabled: number;
  /** Jobs whose latest run failed (KPI). */
  failing: number;
  /** Optional jobs whose latest run completed with a warning (e.g. silent skip). */
  warning?: number;
  /** Relative caption of the most recent run across all jobs, or "—". */
  lastRun: string;
  /** Per-row Enable/Disable, Dry run and Send now. */
  manageable?: boolean;
  /** Optional notice under the opener (e.g. CRON_SECRET missing). */
  notice?: ReactNode;
  /** Optional opener action, e.g. the "Activate all" control (WAP-193). */
  headerAction?: ReactNode;
  /** Optional AI provider health rows for the unified 10-second cockpit. */
  aiProviders?: readonly AIProviderHealthRow[];
}

const STATUS_TOKEN_COLOR: Record<EmailCronDisplayStatus, TokenColor> = {
  Success: 'green',
  Warning: 'yellow',
  Failed: 'red',
  Disabled: 'gray',
  Pending: 'blue',
};

type CronFilter = 'All' | 'Failing' | 'Warning' | 'Disabled' | 'Pending';

const FILTER_OPTIONS: ReadonlyArray<{ key: CronFilter; match?: EmailCronDisplayStatus }> = [
  { key: 'All' },
  { key: 'Failing', match: 'Failed' },
  { key: 'Warning', match: 'Warning' },
  { key: 'Disabled', match: 'Disabled' },
  { key: 'Pending', match: 'Pending' },
];

const CIRCUIT_TOKEN_COLOR: Record<AIProviderHealthRow['circuitState'], TokenColor> = {
  closed: 'green',
  'half-open': 'yellow',
  open: 'red',
  unavailable: 'gray',
};

export function EmailCronsKit({
  jobs,
  totalJobs,
  enabled,
  failing,
  warning,
  lastRun,
  manageable = false,
  notice,
  headerAction,
  aiProviders,
}: EmailCronsKitProps) {
  const [filter, setFilter] = useState<CronFilter>('All');
  const computedWarning = warning ?? jobs.filter((row) => row.status === 'Warning').length;
  const filteredJobs = useMemo(() => {
    const active = FILTER_OPTIONS.find((opt) => opt.key === filter);
    if (!active?.match) return jobs;
    return jobs.filter((row) => row.status === active.match);
  }, [filter, jobs]);

  const actions = (row: EmailCronRow) => (
    <EmailCronRowActions id={row.id} name={row.job} enabled={row.enabled ?? row.status !== 'Disabled'} />
  );
  const kpis: KpiItem[] = [
    { label: 'Total Jobs', value: totalJobs },
    { label: 'Enabled', value: enabled },
    { label: 'Failing', value: failing, tone: failing > 0 ? 'danger' : undefined },
    ...(computedWarning > 0 ? [{ label: 'Warning', value: computedWarning, tone: 'warn' as const }] : []),
    { label: 'Last Run', value: lastRun },
  ];

  const columns: Column<EmailCronRow>[] = [
    {
      key: 'job',
      header: 'Email job',
      render: (row) => (
        <div style={{ minWidth: 0 }}>
          <span style={{ fontWeight: 700, fontSize: 13 }}>{row.job}</span>
          {row.category ? (
            <span style={{ marginLeft: 8, fontSize: 13, color: 'var(--wa-muted)' }}>{row.category}</span>
          ) : null}
          {row.lastSummary ? (
            <div style={{ fontSize: 13, color: 'var(--wa-muted)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 360 }}>
              {row.lastSummary}
            </div>
          ) : null}
        </div>
      ),
    },
    {
      key: 'schedule',
      header: 'Schedule',
      render: (row) => <span style={{ color: 'var(--wa-muted)' }}>{row.schedule}</span>,
    },
    {
      key: 'lastRun',
      header: 'Last run',
      render: (row) => <span style={{ color: 'var(--wa-muted)' }}>{row.lastRun}</span>,
    },
    {
      key: 'status',
      header: 'Status',
      render: (row) => <Token label={row.status} size="sm" color={STATUS_TOKEN_COLOR[row.status]} />,
    },
  ];
  if (manageable) {
    columns.push({ key: 'actions', header: 'Actions', render: actions });
  }

  return (
    <DesignSurface surface="dense" className="wa-p-6">
      <PageOpener className="wa-mb-5"
        title="Email Crons"
        kicker="System"
        lede="Automated email & workflow jobs"
        action={headerAction}
      />

      {notice}

      <div className="wa-mb-5">
        <KpiStrip items={kpis} />
      </div>

      {jobs.length > 1 ? (
        <nav
          aria-label="Filter cron jobs by status"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 8,
            marginBottom: 12,
          }}
        >
          {FILTER_OPTIONS.map((option) => {
            const count = option.match
              ? jobs.filter((row) => row.status === option.match).length
              : jobs.length;
            const active = filter === option.key;
            return (
              <button
                key={option.key}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(option.key)}
                className="wa-kit-focus"
                style={{
                  minHeight: 44,
                  padding: '0 14px',
                  borderRadius: 999,
                  border: active ? '1px solid var(--wa-accent-fill)' : '1px solid var(--wa-border)',
                  background: active ? 'var(--wa-accent-fill)' : 'var(--wa-surface)',
                  color: active ? 'var(--wa-on-accent-control)' : 'var(--wa-text)',
                  fontSize: 13,
                  fontWeight: active ? 700 : 600,
                  cursor: 'pointer',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {option.key} · {count}
              </button>
            );
          })}
        </nav>
      ) : null}

      <DataTable<EmailCronRow>
        columns={columns}
        rows={filteredJobs}
        rowKey={(row) => row.id}
        minWidth={manageable ? 900 : 640}
        mobile="cards"
        cardRender={(row) => (
          <Card>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 10,
              }}
            >
              <div style={{ minWidth: 0, flex: 1 }}>
                <div
                  style={{
                    fontWeight: 700,
                    fontSize: 13,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {row.job}
                </div>
                <div
                  style={{
                    fontSize: 13,
                    color: 'var(--wa-muted)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {row.schedule}
                </div>
                {row.lastSummary ? (
                  <div
                    style={{
                      fontSize: 13,
                      color: 'var(--wa-muted)',
                      marginTop: 4,
                    }}
                  >
                    {row.lastSummary}
                  </div>
                ) : null}
              </div>
              <div style={{ flexShrink: 0 }}>
                <Token label={row.status} size="sm" color={STATUS_TOKEN_COLOR[row.status]} />
              </div>
            </div>
            <div
              style={{
                display: 'flex',
                alignItems: 'baseline',
                justifyContent: 'space-between',
                gap: 8,
                fontSize: 13,
                color: 'var(--wa-muted)',
                marginTop: 12,
              }}
            >
              <span>
                Last run <b style={{ color: 'var(--wa-text)' }}>{row.lastRun}</b>
              </span>
            </div>
            {manageable ? <div style={{ marginTop: 12 }}>{actions(row)}</div> : null}
          </Card>
        )}
        emptyTitle="No email crons registered"
        emptyDescription="Registered email and workflow jobs will appear here."
      />

      <p
        style={{
          textAlign: 'center',
          fontSize: 13,
          color: 'var(--wa-muted)',
          marginTop: 16,
        }}
      >
        Showing {filteredJobs.length} of {totalJobs}
      </p>

      {aiProviders && aiProviders.length > 0 ? (
        <section
          aria-labelledby="ai-provider-health-heading"
          className="wa-kit-card"
          style={{ marginTop: 20, padding: 'var(--wa-pad)' }}
        >
          <h2
            id="ai-provider-health-heading"
            style={{ margin: '0 0 12px', fontSize: 15, fontWeight: 700, color: 'var(--wa-text)' }}
          >
            AI Provider Health
          </h2>
          <ul
            style={{
              margin: 0,
              padding: 0,
              listStyle: 'none',
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            {aiProviders.map((row, index) => (
              <li
                key={row.provider}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  paddingBlock: 10,
                  borderTop: index > 0 ? '1px solid var(--wa-border)' : undefined,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                  <span style={{ fontWeight: 700, fontSize: 13, color: 'var(--wa-text)' }}>
                    {row.provider}
                  </span>
                  <span style={{ marginLeft: 8, fontSize: 13, color: 'var(--wa-muted)' }}>
                    {row.configured ? 'Configured' : 'Not configured'}
                  </span>
                  {row.lastErrorSummary ? (
                    <div style={{ fontSize: 13, color: 'var(--wa-muted)', marginTop: 2 }}>
                      {row.lastErrorSummary}
                    </div>
                  ) : null}
                </div>
                <Token
                  label={row.circuitState === 'closed' ? 'Healthy' : row.circuitState === 'open' ? 'Open' : row.circuitState === 'half-open' ? 'Recovering' : 'Unavailable'}
                  size="sm"
                  color={CIRCUIT_TOKEN_COLOR[row.circuitState]}
                />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </DesignSurface>
  );
}
