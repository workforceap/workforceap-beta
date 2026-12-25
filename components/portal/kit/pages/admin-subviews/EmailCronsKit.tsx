'use client';

import { useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { Card } from '@astryxdesign/core/Card';
import { Token, type TokenColor } from '@astryxdesign/core/Token';
import {
  DesignSurface,
  PageOpener,
  DataTable,
  cx,
  type Column,
} from '@/components/portal/kit';
import { EmailCronRowActions } from './EmailCronRowActions';
import styles from './EmailCronsKit.module.css';

/**
 * Automation, Notifications & AI Trust Cockpit (dense WorkforceAP surface).
 * Target route: /admin/email-crons
 *
 * Features a flat 4-metric hairline KPI band (Healthy, Warnings, Failed,
 * AI Failover Ready), a 1-line crimson-active filter bar + instant search,
 * inline last-run telemetry with safe Next Action deep links, and a horizontal
 * Live AI Provider Routing & Circuit Breakers strip (decoupled from lib/ai/**).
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
  /** Total registered email/cron jobs. */
  totalJobs: number;
  /** Jobs currently enabled. */
  enabled: number;
  /** Jobs whose latest run failed. */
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

/** Humanize internal diagnostic summaries while preserving machine codes in badges. */
function renderCronSummary(raw: string): ReactNode {
  if (raw === 'no_skillsets_configured') {
    return (
      <>
        Coursera skillsets not linked yet{' '}
        <code className={styles.summaryCode}>{raw}</code>
      </>
    );
  }
  if (raw === 'Skipped: no skillsets configured') {
    return 'Coursera skillsets not linked yet — connect skillsets in Coursera settings.';
  }
  if (raw.includes(' ') && /[a-z]_[a-z]/i.test(raw)) {
    return raw.replace(/([a-z])_([a-z])/gi, '$1 $2');
  }
  return raw;
}

/** Safe Next Action deep links derived strictly from known job ids/categories. */
export function resolveCronNextAction(row: EmailCronRow): { href: string; label: string } | null {
  const key = `${row.id} ${row.category ?? ''}`.toLowerCase();
  if (key.includes('coursera')) return { href: '/admin/coursera', label: 'Configure' };
  if (key.includes('message') || key.includes('sla')) return { href: '/admin/messages', label: 'Open Inbox' };
  if (key.includes('at-risk') || key.includes('stall') || key.includes('risk')) {
    return { href: '/counselor/at-risk', label: 'Review Queue' };
  }
  if (key.includes('wioa') || key.includes('report') || key.includes('outcome')) {
    return { href: '/admin/reports', label: 'View Reports' };
  }
  return null;
}

const EMAIL_CRONS_PAGE_SIZE = 10;

const STATUS_PRIORITY: Record<EmailCronDisplayStatus, number> = {
  Failed: 0,
  Warning: 1,
  Success: 2,
  Pending: 3,
  Disabled: 4,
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
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);

  const computedHealthy = jobs.filter((row) => row.status === 'Success').length;
  const computedWarning = warning ?? jobs.filter((row) => row.status === 'Warning').length;

  const normalizedQuery = query.trim().toLowerCase();
  const filteredJobs = useMemo(() => {
    const active = FILTER_OPTIONS.find((opt) => opt.key === filter);
    const matching = jobs.filter((row) => {
      if (active?.match && row.status !== active.match) return false;
      if (!normalizedQuery) return true;
      const haystack = `${row.job} ${row.id} ${row.category ?? ''} ${row.lastSummary ?? ''}`.toLowerCase();
      return haystack.includes(normalizedQuery);
    });
    return matching
      .map((row, idx) => ({ row, idx }))
      .sort((a, b) => {
        const byStatus = STATUS_PRIORITY[a.row.status] - STATUS_PRIORITY[b.row.status];
        if (byStatus !== 0) return byStatus;
        const aHasRun = a.row.lastRun !== '—' ? 0 : 1;
        const bHasRun = b.row.lastRun !== '—' ? 0 : 1;
        if (aHasRun !== bHasRun) return aHasRun - bHasRun;
        return a.idx - b.idx;
      })
      .map(({ row }) => row);
  }, [filter, jobs, normalizedQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredJobs.length / EMAIL_CRONS_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageStart = (safePage - 1) * EMAIL_CRONS_PAGE_SIZE;
  const pagedJobs = filteredJobs.slice(pageStart, pageStart + EMAIL_CRONS_PAGE_SIZE);

  const activeProviders = aiProviders?.filter((p) => p.configured && p.circuitState !== 'unavailable') ?? [];
  const healthyProviders = activeProviders.filter((p) => p.circuitState === 'closed');
  const failoverDisplay = aiProviders && aiProviders.length > 0
    ? activeProviders.length > 0
      ? `${Math.round((healthyProviders.length / activeProviders.length) * 100)}%`
      : '0%'
    : `${enabled}/${totalJobs}`;
  const failoverSub = aiProviders && aiProviders.length > 0
    ? `${healthyProviders.length} of ${activeProviders.length} endpoints OK`
    : `Last run ${lastRun}`;

  const renderActions = (row: EmailCronRow) => {
    const nextAction = resolveCronNextAction(row);
    return (
      <div className={styles.actionCell}>
        {nextAction ? (
          <Link href={nextAction.href} className={cx('wa-kit-focus', styles.nextActionLink)}>
            {nextAction.label} <ArrowRight size={13} aria-hidden="true" />
          </Link>
        ) : null}
        {manageable ? (
          <EmailCronRowActions id={row.id} name={row.job} enabled={row.enabled ?? row.status !== 'Disabled'} />
        ) : null}
      </div>
    );
  };

  const showActionsColumn = manageable || jobs.some((row) => Boolean(resolveCronNextAction(row)));

  const columns: Column<EmailCronRow>[] = [
    {
      key: 'job',
      header: 'Job name',
      render: (row) => (
        <div style={{ minWidth: 0 }}>
          <span className={styles.jobName}>{row.job}</span>
          {row.category ? <span className={styles.jobCategory}>{row.category}</span> : null}
          {row.lastSummary ? <div className={styles.jobSummary}>{renderCronSummary(row.lastSummary)}</div> : null}
        </div>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (row) => <Token label={row.status} size="sm" color={STATUS_TOKEN_COLOR[row.status]} />,
    },
    {
      key: 'schedule',
      header: 'Schedule',
      render: (row) => <span style={{ color: 'var(--wa-muted)', fontSize: 13 }}>{row.schedule}</span>,
    },
    {
      key: 'lastRun',
      header: 'Last run',
      render: (row) => (
        <span style={{ color: 'var(--wa-muted)', fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>
          {row.lastRun}
        </span>
      ),
    },
  ];
  if (showActionsColumn) {
    columns.push({ key: 'actions', header: 'Actions', render: renderActions });
  }

  return (
    <DesignSurface surface="dense" className="wa-p-6">
      <PageOpener
        className="wa-mb-5"
        title="Automation, Notifications & AI Trust"
        kicker="System"
        lede={`${totalJobs} scheduled jobs · Last run ${lastRun}`}
        action={headerAction}
      />

      {notice}

      {/* Flat 4-metric hairline KPI strip */}
      <section className={cx(styles.kpiBand, 'wa-mb-5')} aria-label="Automation health summary">
        <div className={styles.kpiCell}>
          <span className={styles.kpiLabel}>
            <span className={cx(styles.kpiDot, styles.kpiDotOk)} aria-hidden="true" />
            Healthy
          </span>
          <span className={styles.kpiValue}>{computedHealthy}</span>
          <span className={styles.kpiSub}>Active &amp; verified</span>
        </div>
        <div className={styles.kpiCell}>
          <span className={styles.kpiLabel}>
            <span className={cx(styles.kpiDot, styles.kpiDotWarn)} aria-hidden="true" />
            Warnings
          </span>
          <span className={styles.kpiValue}>{computedWarning}</span>
          <span className={styles.kpiSub}>{computedWarning > 0 ? 'Action suggested' : 'No warnings'}</span>
        </div>
        <div className={styles.kpiCell}>
          <span className={styles.kpiLabel}>
            <span className={cx(styles.kpiDot, styles.kpiDotDanger)} aria-hidden="true" />
            Failed
          </span>
          <span className={styles.kpiValue}>{failing}</span>
          <span className={styles.kpiSub}>{failing > 0 ? 'Needs attention' : 'Zero disruptions'}</span>
        </div>
        <div className={styles.kpiCell}>
          <span className={styles.kpiLabel}>
            <span className={cx(styles.kpiDot, styles.kpiDotInfo)} aria-hidden="true" />
            {aiProviders && aiProviders.length > 0 ? 'AI Failover Ready' : 'Jobs Enabled'}
          </span>
          <span className={styles.kpiValue}>{failoverDisplay}</span>
          <span className={styles.kpiSub}>{failoverSub}</span>
        </div>
      </section>

      {jobs.length > 1 ? (
        <div className={styles.toolbar}>
          <nav aria-label="Filter cron jobs by status" className={styles.filterGroup}>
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
                  onClick={() => {
                    setFilter(option.key);
                    setPage(1);
                  }}
                  className={cx('wa-kit-focus', styles.filterPill, active && styles.filterPillActive)}
                >
                  {option.key} · {count}
                </button>
              );
            })}
          </nav>
          <input
            type="search"
            aria-label="Search jobs and routes"
            placeholder="Search jobs & routes…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setPage(1);
            }}
            className={cx('wa-kit-focus', styles.searchInput)}
          />
        </div>
      ) : null}

      <DataTable<EmailCronRow>
        columns={columns}
        rows={pagedJobs}
        rowKey={(row) => row.id}
        minWidth={showActionsColumn ? 920 : 640}
        mobile="cards"
        pagination={{
          page: safePage,
          pageSize: EMAIL_CRONS_PAGE_SIZE,
          totalItems: filteredJobs.length,
          onChange: setPage,
          label: 'Cron jobs pagination',
        }}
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
                <div className={styles.jobName}>{row.job}</div>
                <div style={{ fontSize: 13, color: 'var(--wa-muted)' }}>{row.schedule}</div>
                {row.lastSummary ? (
                  <div style={{ fontSize: 13, color: 'var(--wa-muted)', marginTop: 4 }}>
                    {renderCronSummary(row.lastSummary)}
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
            {showActionsColumn ? <div style={{ marginTop: 12 }}>{renderActions(row)}</div> : null}
          </Card>
        )}
        emptyTitle={normalizedQuery || filter !== 'All' ? 'No matching jobs' : 'No email crons registered'}
        emptyDescription={
          normalizedQuery || filter !== 'All'
            ? 'Clear the filter or search query to view all scheduled jobs.'
            : 'Registered email and workflow jobs will appear here.'
        }
      />

      <p
        style={{
          textAlign: 'center',
          fontSize: 13,
          color: 'var(--wa-muted)',
          marginTop: 16,
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        {filteredJobs.length > EMAIL_CRONS_PAGE_SIZE
          ? `Showing ${pageStart + 1}–${Math.min(pageStart + EMAIL_CRONS_PAGE_SIZE, filteredJobs.length)} of ${filteredJobs.length} (${totalJobs} total)`
          : `Showing ${filteredJobs.length} of ${totalJobs}`}
      </p>

      {aiProviders && aiProviders.length > 0 ? (
        <section
          aria-labelledby="ai-provider-health-heading"
          className={styles.providerPanel}
        >
          <div className={styles.providerHead}>
            <h2 id="ai-provider-health-heading" className={styles.providerTitle}>
              Live AI Provider Routing &amp; Circuit Breakers
            </h2>
            <span className={styles.providerCount}>
              {activeProviders.length} endpoints active
            </span>
          </div>
          <ul className={styles.providerList}>
            {aiProviders.map((row) => (
              <li key={row.provider} className={styles.providerRow}>
                <div className={styles.providerMeta}>
                  <span className={styles.providerName}>{row.provider}</span>
                  <span className={styles.providerRole}>
                    {row.configured ? 'Configured' : 'Not configured'}
                  </span>
                  {row.lastErrorSummary ? (
                    <div className={styles.providerDetail}>{row.lastErrorSummary}</div>
                  ) : null}
                </div>
                <Token
                  label={
                    row.circuitState === 'closed'
                      ? 'Healthy'
                      : row.circuitState === 'open'
                        ? 'Open'
                        : row.circuitState === 'half-open'
                          ? 'Recovering'
                          : 'Unavailable'
                  }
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
