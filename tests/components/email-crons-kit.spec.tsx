import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  EmailCronsKit,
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
  it('renders warning KPI, job summaries, and filters by status', () => {
    render(
      <EmailCronsKit
        jobs={JOBS}
        totalJobs={3}
        enabled={3}
        failing={1}
        lastRun="5m ago"
      />,
    );

    expect(screen.getAllByText('Warning').length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByText('no_skillsets_configured').length).toBeGreaterThan(0);
    expect(screen.getAllByText('SMTP timeout').length).toBeGreaterThan(0);
    expect(screen.getByText('Showing 3 of 3')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Warning · 1' }));
    expect(screen.getAllByText('Coursera sync').length).toBeGreaterThan(0);
    expect(screen.queryByText('At-risk alerts')).toBeNull();
    expect(screen.getByText('Showing 1 of 3')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Failing · 1' }));
    expect(screen.getAllByText('At-risk alerts').length).toBeGreaterThan(0);
    expect(screen.queryByText('Coursera sync')).toBeNull();
  });

  it('renders decoupled AI provider health rows when provided', () => {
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

    expect(screen.getByRole('heading', { name: 'AI Provider Health' })).toBeInTheDocument();
    expect(screen.getByText('Groq')).toBeInTheDocument();
    expect(screen.getByText('429 rate limit')).toBeInTheDocument();
    expect(screen.getByText('Anthropic')).toBeInTheDocument();
    expect(screen.getByText('Healthy')).toBeInTheDocument();
    expect(screen.getByText('Open')).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
  });
});
