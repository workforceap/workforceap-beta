import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  EmailCronsKit,
  resolveCronNextAction,
  type AIProviderHealthRow,
  type EmailCronRow,
} from '@/components/portal/kit/pages/admin-subviews/EmailCronsKit';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

afterEach(cleanup);

const JOBS: EmailCronRow[] = [
  {
    id: 'weekly-recap',
    job: 'Weekly recap',
    schedule: 'Sun 6PM',
    lastRun: '3h ago',
    status: 'Success',
    enabled: true,
    category: 'Member',
    lastSummary: 'Sent 42 digests',
  },
  {
    id: 'coursera-sync',
    job: 'Coursera sync',
    schedule: 'Every 6h',
    lastRun: '1h ago',
    status: 'Warning',
    enabled: true,
    category: 'Sync',
    lastSummary: 'no_skillsets_configured',
  },
  {
    id: 'at-risk-alerts',
    job: 'At-risk alerts',
    schedule: 'Daily 9AM',
    lastRun: '5m ago',
    status: 'Failed',
    enabled: true,
    category: 'Counselor',
    lastSummary: 'SMTP timeout',
  },
];

const PROVIDERS: AIProviderHealthRow[] = [
  { provider: 'Groq', configured: true, circuitState: 'open', lastErrorSummary: '429 rate limit' },
  { provider: 'Anthropic', configured: true, circuitState: 'closed' },
  { provider: 'Gemini', configured: false, circuitState: 'unavailable' },
];

describe('EmailCronsKit 10-second cockpit', () => {
  it('renders flat KPI band, job summaries, next-action deep links, filters, and instant search', () => {
    render(
      <EmailCronsKit
        jobs={JOBS}
        totalJobs={3}
        enabled={3}
        failing={1}
        lastRun="5m ago"
      />,
    );

    expect(screen.getByText('Healthy')).toBeInTheDocument();
    expect(screen.getByText('Warnings')).toBeInTheDocument();
    expect(screen.getAllByText('Failed').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('no_skillsets_configured').length).toBeGreaterThan(0);
    expect(screen.getAllByText('SMTP timeout').length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: /Configure/ })[0]).toHaveAttribute('href', '/admin/coursera');
    expect(screen.getAllByRole('link', { name: /Review Queue/ })[0]).toHaveAttribute('href', '/counselor/at-risk');
    expect(screen.getByText('Showing 3 of 3')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Warning · 1' }));
    expect(screen.getAllByText('Coursera sync').length).toBeGreaterThan(0);
    expect(screen.queryByText('At-risk alerts')).toBeNull();
    expect(screen.getByText('Showing 1 of 3')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'All · 3' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search jobs and routes' }), {
      target: { value: 'smtp' },
    });
    expect(screen.getAllByText('At-risk alerts').length).toBeGreaterThan(0);
    expect(screen.queryByText('Coursera sync')).toBeNull();
    expect(screen.getByText('Showing 1 of 3')).toBeInTheDocument();
  });

  it('maps known job ids to safe admin deep links', () => {
    expect(resolveCronNextAction({ id: 'message-sla-escalation', job: 'SLA', schedule: '4h', lastRun: '1m', status: 'Success' })).toEqual({
      href: '/admin/messages',
      label: 'Open Inbox',
    });
    expect(resolveCronNextAction({ id: 'wioa-report', job: 'WIOA', schedule: '1mo', lastRun: '2d', status: 'Success' })).toEqual({
      href: '/admin/reports',
      label: 'View Reports',
    });
    expect(resolveCronNextAction({ id: 'weekly-recap', job: 'Recap', schedule: '7d', lastRun: '1d', status: 'Success' })).toBeNull();
  });

  it('renders Live AI Provider Routing & Circuit Breakers and AI Failover Ready KPI', () => {
    render(
      <EmailCronsKit
        jobs={JOBS}
        totalJobs={3}
        enabled={3}
        failing={1}
        lastRun="5m ago"
        aiProviders={PROVIDERS}
      />,
    );

    expect(screen.getByText('AI Failover Ready')).toBeInTheDocument();
    expect(screen.getByText('50%')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 endpoints OK')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Live AI Provider Routing & Circuit Breakers' })).toBeInTheDocument();
    expect(screen.getByText('2 endpoints active')).toBeInTheDocument();
    expect(screen.getByText('Groq')).toBeInTheDocument();
    expect(screen.getByText('429 rate limit')).toBeInTheDocument();
    expect(screen.getByText('Anthropic')).toBeInTheDocument();
    expect(screen.getAllByText('Healthy').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Open')).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
  });

  it('paginates large cron registries at 10 jobs per page and surfaces warnings/failures on page 1', () => {
    const manyJobs: EmailCronRow[] = Array.from({ length: 24 }, (_, idx) => ({
      id: `job-${idx + 1}`,
      job: `Scheduled Job ${idx + 1}`,
      schedule: 'Daily 6AM',
      lastRun: idx < 5 ? '2h ago' : '—',
      status: idx === 22 ? 'Failed' : idx === 23 ? 'Warning' : 'Success',
      enabled: true,
    }));

    render(
      <EmailCronsKit
        jobs={manyJobs}
        totalJobs={24}
        enabled={24}
        failing={1}
        lastRun="5m ago"
      />,
    );

    expect(screen.getByText('Showing 1–10 of 24 (24 total)')).toBeInTheDocument();
    // Warning (job 24) and Failed (job 23) sort onto Page 1 instead of hiding on Page 3
    expect(screen.getAllByText('Scheduled Job 23').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Scheduled Job 24').length).toBeGreaterThan(0);
    expect(screen.queryByText('Scheduled Job 20')).toBeNull();
  });
});
