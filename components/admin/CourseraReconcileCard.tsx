'use client';

import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import { ArrowRight, RefreshCw } from 'lucide-react';
import { DataTable, type Column } from '@/components/portal/kit/DataTable';
import { FormField } from '@/components/portal/kit/FormField';
import { KitTableToolbar } from '@/components/portal/kit/KitTableToolbar';
import { KIT_TABLE_PAGE_SIZE } from '@/components/portal/kit/kitTableUrlState';
import { StatusTag } from '@/components/portal/kit/StatusTag';
import type { KitTone } from '@/components/portal/kit/tokens';
import type { HealthRow, HealthStatus } from '@/lib/coursera/integrationHealth';
import type { IntegrationReport } from '@/lib/coursera/integrationReport';
import { fetchWithTimeout } from '@/lib/fetchWithTimeout';
import styles from './CourseraReconcileCard.module.css';

const statuses = {
  'missing-assignment': { label: 'Assignment missing', tone: 'warn' },
  'course-mismatch': { label: 'Course mismatch', tone: 'alert' },
  'sync-failed': { label: 'Sync failed', tone: 'danger' },
  unverified: { label: 'Unverified', tone: 'muted' },
  synced: { label: 'Fully synced', tone: 'ok' },
} satisfies Record<HealthStatus, { label: string; tone: KitTone }>;

const coverageNotice = {
  complete: null,
  partial: 'Coursera returned a partial roster. Missing records do not confirm a missing membership.',
  failed: 'The Coursera check failed. Showing WorkforceAP records only.',
  unavailable: 'Coursera membership checks are unavailable for this organization. Showing WorkforceAP records only.',
};

const assignment = { assigned: 'Assigned', missing: 'No assignment', legacy: 'Legacy record only' };
const membership = {
  confirmed: 'Confirmed', missing: 'Not found in expected program', unknown: 'Unverified', conflict: 'Conflicting records',
  listed: 'Listed · active status unknown', invited: 'Invited · not confirmed', inactive: 'Inactive',
};
const day = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' });
const timestamp = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' });

function Identity({ row }: { row: HealthRow }) {
  return (
    <div className={styles.identity}>
      <strong title={row.fullName || row.email}>{row.fullName || row.email}</strong>
      {row.fullName && <span className="wa-kit-meta" title={row.email}>{row.email}</span>}
    </div>
  );
}

function Progress({ row }: { row: HealthRow }) {
  return (
    <div>
      <strong>{row.evidenceTruncated ? 'At least ' : ''}{row.completed} completed</strong>
      <div className="wa-kit-meta wa-kit-table-cell--nowrap">{row.lastActivityAt ? `Active ${day.format(new Date(row.lastActivityAt))}` : 'No activity date'}</div>
      {row.evidenceTruncated && <div className="wa-kit-meta">Partial history</div>}
    </div>
  );
}

function Verdict({ row }: { row: HealthRow }) {
  const { label, tone } = statuses[row.status];
  return <StatusTag tone={tone}>{label}</StatusTag>;
}

function ReviewLink({ row }: { row: HealthRow }) {
  return (
    <Link
      href={`/admin/members/${encodeURIComponent(row.userId)}`}
      prefetch={false}
      aria-label={`Review learner: ${row.fullName || row.email}`}
      className={`wa-kit-focus ${styles.link}`}
    >
      Review learner <ArrowRight size={15} aria-hidden />
    </Link>
  );
}

function Evidence({ row }: { row: HealthRow }) {
  return (
    <div className={styles.evidence}>
      <p>{row.reason}</p>
      <dl className={styles.facts}>
        <div><dt>Program assignment</dt><dd>{assignment[row.assignment]}</dd></div>
        <div><dt>WorkforceAP approval</dt><dd>{row.approved ? 'Approved' : 'No approval recorded'}</dd></div>
        <div><dt>Coursera membership</dt><dd>
          {membership[row.membership]}{row.membershipSource === 'report' ? ' · enrollment report' : ''}
        </dd></div>
        <div><dt>Last progress sync</dt><dd>{row.lastSyncedAt ? timestamp.format(new Date(row.lastSyncedAt)) : 'No sync date'}</dd></div>
      </dl>
      <p><strong>Next step:</strong> <span>{row.nextStep}</span></p>
    </div>
  );
}

const columns: Column<HealthRow>[] = [
  { key: 'identity', header: 'Learner', minWidth: '13rem', rowHeader: true, render: (row) => <Identity row={row} /> },
  { key: 'program', header: 'Program', render: (row) => <div className={styles.program}>{row.program || assignment[row.assignment]}</div> },
  { key: 'progress', header: 'Course progress', minWidth: '10rem', render: (row) => <Progress row={row} /> },
  { key: 'status', header: 'Status', render: (row) => <Verdict row={row} /> },
  { key: 'action', header: 'Action', render: (row) => <ReviewLink row={row} /> },
];

function MobileRecord({ row }: { row: HealthRow }) {
  return (
    <article className={styles.mobile}>
      <Identity row={row} />
      <Verdict row={row} />
      <div>{row.program || assignment[row.assignment]}</div>
      <Progress row={row} />
      <details>
        <summary className="wa-kit-focus">Evidence and next step</summary>
        <Evidence row={row} />
      </details>
      <ReviewLink row={row} />
    </article>
  );
}

function LearnerResults({ rows }: { rows: HealthRow[] }) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<HealthStatus | 'all'>('all');
  const [reason, setReason] = useState('');
  const [page, setPage] = useState(1);
  const query = search.trim().toLowerCase();
  const hits = rows.filter((row) =>
    !query || [row.fullName, row.email, row.program].some((text) => text?.toLowerCase().includes(query)),
  );
  const visible = filter === 'all' ? hits : hits.filter((row) => row.status === filter);
  const reasons = new Map<string, number>();
  if (filter === 'unverified') {
    for (const row of visible) reasons.set(row.reason, (reasons.get(row.reason) ?? 0) + 1);
  }
  const filtered = reason ? visible.filter((row) => row.reason === reason) : visible;
  const offset = (page - 1) * KIT_TABLE_PAGE_SIZE;

  function selectView(view: typeof filter) {
    setReason('');
    setPage(1);
    setFilter(view);
  }

  return (
    <>
      <KitTableToolbar
        searchLabel="Search learners by name, email or program"
        searchPlaceholder="Search learners"
        searchValue={search}
        onSearchChange={(value) => { setSearch(value); setReason(''); setPage(1); }}
        viewsLabel="Filter by integration status"
        views={[
          { key: 'all', label: 'All', count: hits.length, active: filter === 'all', onSelect: () => selectView('all') },
          ...(Object.keys(statuses) as HealthStatus[]).map((status) => ({
            key: status, label: statuses[status].label, active: status === filter,
            count: hits.filter((row) => row.status === status).length,
            onSelect: () => selectView(status),
          })),
        ]}
      />
      {reasons.size > 0 && (
        <FormField label="Reason for review">
          <select className={`wa-kit-control ${styles.reasonFilter}`} value={reason}
            onChange={(event) => { setReason(event.target.value); setPage(1); }}>
            <option value="">All reasons ({visible.length})</option>
            {[...reasons].sort((a, b) => b[1] - a[1]).map(([text, count]) => (
              <option key={text} value={text}>{text} ({count})</option>
            ))}
          </select>
        </FormField>
      )}
      <DataTable
        caption="Learner integration health"
        columns={columns}
        rows={filtered.slice(offset, offset + KIT_TABLE_PAGE_SIZE)}
        rowKey={(row) => row.userId}
        rowLabel={(row) => row.fullName || row.email}
        renderSubRow={(row) => <Evidence row={row} />}
        mobile="cards"
        cardRender={(row) => <MobileRecord row={row} />}
        density="compact"
        scrollCue
        stickyHeader
        pagination={{ page, pageSize: KIT_TABLE_PAGE_SIZE, totalItems: filtered.length, onChange: setPage, label: 'Learner results pages' }}
        empty={{
          kind: 'filtered', title: 'No learners match your filters',
          primaryAction: { label: 'Clear filters', onClick: () => { setSearch(''); selectView('all'); } },
        }}
      />
    </>
  );
}

const failure = 'Could not check learners. Try again in a moment.';

type UnlinkedReport = {
  rows: { email: string; fullName: string | null }[];
  total: number;
  nextCursor: string | null;
  programId: string;
};

/** Legacy super-admin tool only. Closing the disclosure clears the addresses. */
export function UnlinkedCourseraAccounts() {
  const [open, setOpen] = useState(false);
  return (
    <details className={`wa-kit-card ${styles.unlinked}`} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="wa-kit-focus">Unlinked Coursera accounts</summary>
      {open && <UnlinkedLookup />}
    </details>
  );
}

function UnlinkedLookup() {
  const [programId, setProgramId] = useState('');
  const [report, setReport] = useState<UnlinkedReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function lookup(cursor?: string) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const params = new URLSearchParams({ unlinked: '1', limit: '100' });
    const program = cursor ? report?.programId : programId.trim();
    if (program) params.set('programId', program);
    if (cursor) params.set('cursor', cursor);
    setReport(null);
    setLoading(true);
    setFailed(false);
    try {
      const data = await fetchWithTimeout(
        `/api/admin/coursera/reconcile?${params}`,
        { cache: 'no-store', signal: controller.signal },
        30_000,
        async (response): Promise<UnlinkedReport> => {
          if (!response.ok) throw new Error();
          return response.json();
        },
      );
      if (!Array.isArray(data.rows) || typeof data.programId !== 'string') throw new Error();
      if (!controller.signal.aborted) setReport(data);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  const next = report?.nextCursor;
  return (
    <div className={styles.center} aria-busy={loading}>
      <p>Review only. Use <a className="wa-kit-focus" href="#inspect-by-email">Inspect by email</a> to verify the identity and program before adding an account.</p>
      <form className={styles.lookup} onSubmit={(event) => { event.preventDefault(); void lookup(); }}>
        <FormField
          label="Coursera program ID (optional)"
          autoComplete="off"
          disabled={loading}
          value={programId}
          maxLength={200}
          pattern="[A-Za-z0-9_\-]+"
          onChange={(event) => { setProgramId(event.target.value); setReport(null); setFailed(false); }}
        />
        <button type="submit" className="wa-kit-cta wa-kit-focus" disabled={loading}>
          {loading ? 'Checking…' : 'Find unlinked accounts'}
        </button>
      </form>
      {failed && <p role="alert">Could not check unlinked accounts. Check access and the program ID, then try again.</p>}
      {report && (
        <>
          <p role="status">
            {report.rows.length} of {report.total} unlinked accounts
            {report.programId ? ` · Program ${report.programId}` : ''}
          </p>
          {report.rows.length > 0 && (
            <ul className={styles.addresses}>
              {report.rows.map((row) => (
                <li key={row.email}>{row.fullName && <strong>{row.fullName} · </strong>}{row.email}</li>
              ))}
            </ul>
          )}
          {next && <button type="button" className="wa-kit-cta wa-kit-cta--ghost wa-kit-focus" onClick={() => lookup(next)}>Next accounts</button>}
        </>
      )}
    </div>
  );
}

export default function CourseraReconcileCard() {
  const titleId = useId();
  const [report, setReport] = useState<IntegrationReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);

  useEffect(() => () => pending.current?.abort(), []);

  async function check(cursor?: string) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError(null);
    setReport(null);
    const params = new URLSearchParams({ limit: '1000' });
    if (cursor) params.set('cursor', cursor);
    try {
      await fetchWithTimeout(
        `/api/admin/coursera/reconcile?${params}`,
        { cache: 'no-store', signal: controller.signal },
        30_000,
        async (response) => {
          if (response.status === 401 || response.status === 403) {
            setError(response.status === 401 ? 'Sign in again to check learners.' : 'You need admin access to check learners.');
            return;
          }
          if (!response.ok && response.status !== 502) throw new Error();
          const result: IntegrationReport = await response.json();
          if (!Array.isArray(result.rows) || !Number.isFinite(Date.parse(result.ranAt))
            || !Object.hasOwn(coverageNotice, result.coverage)
            || (!response.ok && result.coverage !== 'failed')) throw new Error();
          if (!controller.signal.aborted) setReport(result);
        },
      );
    } catch {
      if (!controller.signal.aborted) setError(failure);
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  const nextCursor = report?.nextCursor;
  const notice = report && coverageNotice[report.coverage];
  const retry = error || report?.coverage === 'failed';
  const synced = report?.rows.filter((row) => row.status === 'synced').length ?? 0;
  return (
    <section className={styles.center} aria-labelledby={titleId} aria-busy={loading}>
      <div className={styles.top}>
        <div>
          <h2 id={titleId}>Integration Health Center</h2>
          <p className="wa-kit-meta">
            {report
              ? `Report generated ${timestamp.format(new Date(report.ranAt))}${report.coverage === 'complete' ? ' · Coursera roster checked' : ''}`
              : 'Compare program assignments, Coursera membership and course progress.'}
          </p>
        </div>
        <button type="button" className="wa-kit-cta wa-kit-focus" disabled={loading} onClick={() => check()}>
          <RefreshCw size={16} aria-hidden />
          {loading ? 'Checking learners…' : retry ? 'Try again' : report ? 'Check again' : 'Check learners'}
        </button>
      </div>
      {error && <p className="wa-kit-table-notice" role="alert">{error}</p>}
      {notice && <p className="wa-kit-table-notice" role="alert">{notice}</p>}
      {report && (
        <>
          <div role="status">
            {report.truncated || report.rows.length < report.total ? (
              <p>This batch shows {report.rows.length} of {report.total} learners. Counts and filters apply to this batch.</p>
            ) : null}
            {report.rows.length > 0 ? (
              <strong>{report.rows.length - synced} for review · {synced} fully synced</strong>
            ) : 'No WorkforceAP learners to display.'}
          </div>
          {report.rows.length > 0 && <LearnerResults rows={report.rows} />}
          {nextCursor && (
            <button type="button" className="wa-kit-cta wa-kit-cta--ghost wa-kit-focus" onClick={() => check(nextCursor)}>
              Next batch
            </button>
          )}
        </>
      )}
      <div className="wa-kit-meta">
        Missing an account?{' '}
        <Link prefetch={false} className={`wa-kit-focus ${styles.link}`} href="/admin/coursera?ui=legacy#inspect-by-email">
          Inspect by email
        </Link>
      </div>
    </section>
  );
}
