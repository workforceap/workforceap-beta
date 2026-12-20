'use client';

import { useState, useCallback, useMemo } from 'react';
import { CheckCircle2, Inbox } from 'lucide-react';
import PortalRecordLink from '@/components/portal/PortalRecordLink';
import { Avatar, KitEmptyState } from '@/components/portal/kit';
import { KitTablePager } from '@/components/portal/kit/KitTableShell';
import type { JobPostingApplicationStatus } from '@prisma/client';
import { employerJobPostingApplicationStatusLabel } from '@/lib/employer/jobPostingApplicationStatus';
import { allowedNextJobApplicationStatuses } from '@/lib/employer/applicationStatus';

type Applicant = {
  id: string;
  status: JobPostingApplicationStatus;
  appliedAt: string;
  employerNotes: string | null;
  student: {
    id: string;
    fullName: string | null;
    email: string;
  };
};

const STATUSES: JobPostingApplicationStatus[] = [
  'pending',
  'reviewing',
  'interview',
  'offered',
  'hired',
  'rejected',
];

/** The current stage plus the moves the server accepts from it, in pipeline order. */
function statusOptions(current: JobPostingApplicationStatus): JobPostingApplicationStatus[] {
  const offered = new Set<JobPostingApplicationStatus>([current, ...allowedNextJobApplicationStatuses(current)]);
  return STATUSES.filter((s) => offered.has(s));
}

export default function JobApplicantsClient({
  jobId,
  initialApplicants,
}: {
  jobId: string;
  initialApplicants: Applicant[];
}) {
  const [applicants, setApplicants] = useState(initialApplicants);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | JobPostingApplicationStatus>('all');
  const [page, setPage] = useState(1);
  const APPLICANTS_PAGE_SIZE = 20;

  const filteredApplicants = useMemo(
    () => (statusFilter === 'all' ? applicants : applicants.filter((a) => a.status === statusFilter)),
    [applicants, statusFilter],
  );
  const safePage = Math.min(page, Math.max(1, Math.ceil(filteredApplicants.length / APPLICANTS_PAGE_SIZE)));
  const pagedApplicants = filteredApplicants.slice(
    (safePage - 1) * APPLICANTS_PAGE_SIZE,
    safePage * APPLICANTS_PAGE_SIZE,
  );

  const patchStatus = useCallback(async (applicantId: string, status: JobPostingApplicationStatus) => {
    setBusyId(applicantId);
    setError(null);
    try {
      const res = await fetch(`/api/employer/jobs/${jobId}/applicants?applicantId=${applicantId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(typeof data.error === 'string' ? data.error : 'Update failed');
        return;
      }
      setApplicants((prev) =>
        prev.map((a) => (a.id === applicantId ? { ...a, status: data.application?.status ?? status } : a))
      );
      setSavedId(applicantId);
      setTimeout(() => {
        setSavedId((curr) => (curr === applicantId ? null : curr));
      }, 2200);
    } catch {
      setError('Network error');
    } finally {
      setBusyId(null);
    }
  }, [jobId]);

  if (applicants.length === 0) {
    return (
      <KitEmptyState
        framed
        kind="first"
        title="No applicants yet"
        description="When candidates apply to this job, they will appear here."
        icon={<Inbox size={16} aria-hidden="true" />}
      />
    );
  }

  const initialsFor = (name: string) =>
    name
      .split(' ')
      .filter(Boolean)
      .map((n) => n[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();

  return (
    <div data-kit-list="" style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
      {error && (
        <div
          className="wa-kit-card wa-kit-card--sm"
          style={{ background: 'var(--wa-accent-soft)', color: 'var(--wa-accent-text)', borderColor: 'var(--wa-accent)' }}
          role="alert"
        >
          {error}
        </div>
      )}
      {applicants.length > 5 ? (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.75rem' }}>
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as 'all' | JobPostingApplicationStatus);
              setPage(1);
            }}
            aria-label="Filter applicants by stage"
            className="wa-kit-focus"
            style={{
              minHeight: 40,
              fontSize: '0.8125rem',
              padding: '0.45rem 0.75rem',
              borderRadius: 'var(--wa-radius-sm)',
              border: '1px solid var(--wa-border)',
              background: 'var(--wa-surface)',
              color: 'var(--wa-text)',
            }}
          >
            <option value="all">All stages ({applicants.length})</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {employerJobPostingApplicationStatusLabel(s)}
              </option>
            ))}
          </select>
          <span style={{ fontSize: '0.8125rem', color: 'var(--wa-muted)', fontVariantNumeric: 'tabular-nums' }}>
            {filteredApplicants.length} applicant{filteredApplicants.length === 1 ? '' : 's'}
          </span>
        </div>
      ) : null}
      {/* Mobile cards */}
      <div className="md:wa-hidden wa-flex wa-flex-col" style={{ gap: '0.625rem' }}>
        {pagedApplicants.map((app) => {
          const studentName = app.student.fullName?.trim() || app.student.email;
          return (
            <div key={app.id} className="wa-kit-card wa-kit-card--sm">
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.625rem' }}>
                <Avatar initials={initialsFor(studentName)} size={38} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <p style={{ margin: 0, fontWeight: 700, fontSize: '0.875rem', color: 'var(--wa-text)' }} className="wa-truncate">
                    {studentName}
                  </p>
                  <p style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--wa-muted)' }} className="wa-truncate">
                    {app.student.email}
                  </p>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '0.8125rem', color: 'var(--wa-muted)', fontVariantNumeric: 'tabular-nums' }}>
                  Applied {new Date(app.appliedAt).toLocaleDateString()}
                </span>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  {savedId === app.id ? (
                    <span role="status" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13, fontWeight: 700, color: 'var(--wa-success-dark)' }}>
                      <CheckCircle2 size={14} aria-hidden="true" /> Saved
                    </span>
                  ) : null}
                  <select
                    className="employer-app-status-select wa-kit-focus"
                    value={app.status}
                    disabled={busyId === app.id}
                    aria-label={`Update application status for ${studentName}`}
                    onChange={(e) => patchStatus(app.id, e.target.value as JobPostingApplicationStatus)}
                    style={{
                      minHeight: 38,
                      fontSize: '0.8125rem',
                      padding: '0.375rem 0.625rem',
                      borderRadius: 'var(--wa-radius-sm)',
                      border: '1px solid var(--wa-border)',
                      background: 'var(--wa-surface)',
                      color: 'var(--wa-text)',
                    }}
                  >
                    {statusOptions(app.status).map((s) => (
                      <option key={s} value={s}>
                        {employerJobPostingApplicationStatusLabel(s)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
          );
        })}
      </div>
      {/* Desktop table */}
      <div className="wa-hidden md:wa-block">
        <div className="wa-kit-table-wrap" style={{ overflow: 'hidden' }}>
          <table className="wa-kit-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.875rem' }}>
            <caption className="sr-only">
              Job applicants with candidate name, application date, current status, and review actions.
            </caption>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--wa-border)' }}>
                <th style={{ padding: '0.75rem 1rem', textAlign: 'left', fontWeight: 700, color: 'var(--wa-muted)', fontSize: '0.8125rem', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                  Candidate
                </th>
                <th style={{ padding: '0.75rem 1rem', textAlign: 'left', fontWeight: 700, color: 'var(--wa-muted)', fontSize: '0.8125rem', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                  Applied
                </th>
                <th style={{ padding: '0.75rem 1rem', textAlign: 'left', fontWeight: 700, color: 'var(--wa-muted)', fontSize: '0.8125rem', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                  Status
                </th>
              </tr>
            </thead>
            <tbody>
              {pagedApplicants.map((app) => {
                const studentName = app.student.fullName?.trim() || app.student.email;
                return (
                  <tr key={app.id} style={{ borderBottom: '1px solid var(--wa-border)' }}>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                        <Avatar initials={initialsFor(studentName)} size={34} />
                        <div>
                          <PortalRecordLink
                            href={`/employer/candidates/${app.student.id}?jobId=${encodeURIComponent(jobId)}`}
                            style={{ fontWeight: 700, color: 'var(--wa-text)', textDecoration: 'none' }}
                          >
                            {studentName}
                          </PortalRecordLink>
                          <p style={{ margin: '0.125rem 0 0', fontSize: '0.8125rem', color: 'var(--wa-muted)' }}>
                            {app.student.email}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td style={{ padding: '0.75rem 1rem', color: 'var(--wa-muted)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                      {new Date(app.appliedAt).toLocaleDateString()}
                    </td>
                    <td style={{ padding: '0.75rem 1rem' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                        <select
                          className="employer-app-status-select wa-kit-focus"
                          value={app.status}
                          disabled={busyId === app.id}
                          aria-label={`Update application status for ${studentName}`}
                          onChange={(e) => patchStatus(app.id, e.target.value as JobPostingApplicationStatus)}
                          style={{
                            minHeight: 38,
                            fontSize: '0.8125rem',
                            padding: '0.375rem 0.625rem',
                            borderRadius: 'var(--wa-radius-sm)',
                            border: '1px solid var(--wa-border)',
                            background: 'var(--wa-surface)',
                            color: 'var(--wa-text)',
                          }}
                        >
                          {statusOptions(app.status).map((s) => (
                            <option key={s} value={s}>
                              {employerJobPostingApplicationStatusLabel(s)}
                            </option>
                          ))}
                        </select>
                        {savedId === app.id ? (
                          <span role="status" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13, fontWeight: 700, color: 'var(--wa-success-dark)' }}>
                            <CheckCircle2 size={14} aria-hidden="true" /> Saved
                          </span>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      <KitTablePager
        pagination={{
          page: safePage,
          pageSize: APPLICANTS_PAGE_SIZE,
          totalItems: filteredApplicants.length,
          onChange: setPage,
          label: 'Job applicants pagination',
        }}
      />
    </div>
  );
}
