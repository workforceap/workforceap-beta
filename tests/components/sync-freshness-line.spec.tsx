import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { SyncFreshnessLine } from '@/components/portal/kit/SyncFreshnessLine';
import { LearningLoopStrip } from '@/components/portal/kit/LearningLoopStrip';

afterEach(cleanup);

describe('SyncFreshnessLine', () => {
  it('renders honest fresh sync cadence with timestamp', () => {
    render(<SyncFreshnessLine status="fresh" lastSyncedLabel="2h ago" testId="sync-line" />);
    const el = screen.getByTestId('sync-line');
    expect(el).toHaveAttribute('data-sync-status', 'fresh');
    expect(el).toHaveTextContent('Synced with Coursera 2h ago');
    expect(el).toHaveTextContent('refreshes every 6h');
  });

  it('renders stale warning with role=status when behind schedule', () => {
    render(<SyncFreshnessLine status="stale" lastSyncedLabel="19h ago" testId="sync-line" />);
    const el = screen.getByRole('status');
    expect(el).toHaveAttribute('data-sync-status', 'stale');
    expect(el).toHaveTextContent('19h ago');
    expect(el).toHaveTextContent('may still be updating');
  });

  it('renders unverified sync notice without fabricating a timestamp', () => {
    render(<SyncFreshnessLine status="unverified" testId="sync-line" />);
    const el = screen.getByRole('status');
    expect(el).toHaveAttribute('data-sync-status', 'unverified');
    expect(el).toHaveTextContent('sync check pending');
    expect(el).not.toHaveTextContent('just now');
  });
});

describe('LearningLoopStrip', () => {
  it('renders the 4-step journey with real locked/current/done states', () => {
    render(
      <LearningLoopStrip
        testId="loop-strip"
        steps={[
          { key: 'course', label: 'Course', detail: 'Completion recorded.', state: 'done' },
          { key: 'mission', label: 'Skill Mission', detail: 'Unlocks once complete.', state: 'locked' },
          { key: 'ai-tool', label: 'AI Tool', detail: 'Build your resume bullet.', state: 'current', href: '/dashboard/resume', ctaLabel: 'Open Resume Studio' },
          { key: 'job-ready', label: 'Job Ready', detail: 'Ask your counselor for feedback.', state: 'todo', href: '/dashboard/messages', ctaLabel: 'Message counselor' },
        ]}
      />,
    );

    expect(screen.getByTestId('loop-strip')).toBeInTheDocument();
    expect(screen.getByText('Locked')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Resume Studio/ })).toHaveAttribute('href', '/dashboard/resume');
    expect(screen.getByRole('link', { name: /Open Resume Studio/ })).toHaveClass('wa-kit-cta');
    expect(screen.getByRole('link', { name: /Message counselor/ })).toHaveAttribute('href', '/dashboard/messages');
  });
});
