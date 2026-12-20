import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import en from '@/messages/en.json';
import { pickClientMessageSlice } from '@/lib/i18n/pickRootClientMessages';
import AtRiskDashboard, { AtRiskDashboardView } from '@/components/portal/counselor/AtRiskDashboard';
import CounselorAiDraftButton from '@/components/portal/counselor/CounselorAiDraftButton';
import type { AtRiskMember } from '@/lib/member/atRiskRow';

vi.mock('next/navigation', () => ({
  usePathname: () => '/counselor/at-risk',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/components/portal/counselor/AtRiskDetailModal', () => ({ default: () => null }));
vi.mock('@/components/portal/PortalInlineSpinner', () => ({
  PortalInlineSpinner: () => <span aria-hidden="true" />,
}));

function makeMember(id: string, overrides: Partial<AtRiskMember> = {}): AtRiskMember {
  return {
    userId: `user-${id}`,
    alertId: `alert-${id}`,
    name: `Learner ${id}`,
    email: `${id}@example.test`,
    phone: null,
    score: 80,
    riskLevel: 'CRITICAL',
    status: 'open',
    factors: [{ name: 'inactive', weight: 40, description: 'No portal activity for 12 days' }],
    enrolledProgram: 'Networking and Cybersecurity (Net+, Sec+)',
    enrolledAt: '2026-09-01T00:00:00Z',
    memberSince: '2026-08-15T00:00:00Z',
    profile: null,
    alertCreatedAt: '2026-09-01T00:00:00Z',
    alertUpdatedAt: '2026-09-10T00:00:00Z',
    lastActivityAt: '2026-09-01T00:00:00Z',
    pendingHitlOutreach: null,
    ...overrides,
  };
}

function renderWithIntl(ui: React.ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={pickClientMessageSlice(en, 'portal')}>
      {ui}
    </NextIntlClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Counselor Command Center KPI strip & data-testid contracts', () => {
  it('renders flat 4-KPI strip counts accurately without fetching on mount', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const oldOpen = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
    const freshOpen = new Date().toISOString();

    const rows: AtRiskMember[] = [
      makeMember('A', {
        status: 'open',
        alertCreatedAt: oldOpen,
        pendingHitlOutreach: {
          alertId: 'alert-A', queueId: 'decision-A',
          queuedAt: oldOpen,
          proposedKind: 'stuck',
          verdict: 'true_inactivity',
          daysSinceAnyActivity: 12,
          reasons: ['12d idle'],
        },
      }),
      makeMember('B', {
        status: 'open',
        alertCreatedAt: freshOpen,
        pendingHitlOutreach: {
          alertId: 'alert-B', queueId: 'decision-B',
          queuedAt: freshOpen,
          proposedKind: 'come_back',
          verdict: 'making_progress',
          daysSinceAnyActivity: 1,
          reasons: ['Quiz completed'],
        },
      }),
      makeMember('C', {
        status: 'acknowledged',
        alertCreatedAt: freshOpen,
        pendingHitlOutreach: {
          alertId: 'alert-C', queueId: 'decision-C',
          queuedAt: freshOpen,
          proposedKind: 'stuck',
          verdict: 'sync_unverified',
          daysSinceAnyActivity: 5,
          reasons: ['Coursera sync pending'],
        },
      }),
      makeMember('D', {
        status: 'resolved',
        alertCreatedAt: freshOpen,
      }),
    ];

    renderWithIntl(<AtRiskDashboard initialMembers={rows} />);
    const kpiRegion = screen.getByRole('region', { name: 'Caseload command KPIs' });
    expect(within(kpiRegion).getByText('Need HITL Review')).toBeVisible();
    expect(within(kpiRegion).getByText('Message SLA >48h')).toBeVisible();
    expect(within(kpiRegion).getByText('Making Progress')).toBeVisible();
    expect(within(kpiRegion).getByText('Sync Unverified')).toBeVisible();
    expect(within(kpiRegion).getByText('3')).toBeVisible(); // Need HITL Review: A, B, C
    expect(within(kpiRegion).getAllByText('1').length).toBeGreaterThanOrEqual(2); // SLA >48h: A (1), Sync Unverified: C (1)
    expect(within(kpiRegion).getByText('2')).toBeVisible(); // Making Progress: B + D
    expect(screen.getAllByTestId('hitl-pending-banner')).toHaveLength(3);
    expect(screen.getByTestId('ai-outreach-draft-panel')).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves empty, filtered, error, and bulk-bar testids', () => {
    const { unmount } = renderWithIntl(<AtRiskDashboard initialMembers={[]} />);
    expect(screen.getByTestId('at-risk-clear')).toBeVisible();
    unmount();

    const { unmount: unmountErr } = renderWithIntl(
      <AtRiskDashboard initialMembers={[]} initialError="Unavailable right now." />,
    );
    expect(screen.getByTestId('at-risk-load-failed')).toBeVisible();
    unmountErr();

    renderWithIntl(<AtRiskDashboard initialMembers={[makeMember('One')]} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Learner One' }));
    expect(screen.getByTestId('at-risk-bulk-bar')).toBeVisible();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search at-risk members' }), {
      target: { value: 'nobody-matches-xyz' },
    });
    expect(screen.getByTestId('at-risk-filtered')).toBeVisible();
  });
});

describe('AI Counselor Co-Pilot Outreach Drawer', () => {
  it('drafts via outreach-draft, displays evidence & attribution, supports Switch to Momentum, Approve & Send, and Snooze 7d', async () => {
    const onHitlAction = vi.fn(async () => ({
      ok: true,
      message: 'Snoozed for 7 days.',
      outcome: 'snoozed',
    }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/counselor/outreach-draft') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { mode?: string };
        return Response.json({
          ok: true,
          generatedBy: 'ai',
          attribution: { displayName: 'The WorkforceAP Counselor Team', isTeam: true },
          draft: {
            subject: body.mode === 'momentum' ? 'Great momentum this week!' : 'Checking in on your next step',
            body: body.mode === 'momentum' ? 'Awesome progress on Module 2.' : 'Let us know if you hit any blocker.',
            recommendedMode: body.mode === 'momentum' ? 'momentum' : 'stuck_check_in',
            evidenceUsed: ['Completed 2 Skill Missions', 'Last login 5 days ago'],
            counselorOnlyNote: 'Verify Coursera sync before mentioning deadlines.',
          },
        });
      }
      if (url === '/api/counselor/nudge') {
        return Response.json({ ok: true });
      }
      return Response.json({ error: 'unexpected' }, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const memberA = makeMember('Alpha', {
      pendingHitlOutreach: {
        alertId: 'alert-Alpha', queueId: 'decision-Alpha',
        queuedAt: '2026-09-10T00:00:00Z',
        proposedKind: 'stuck',
        verdict: 'true_inactivity',
        daysSinceAnyActivity: 6,
        reasons: ['6d idle'],
      },
    });
    const memberB = makeMember('Beta', { score: 60, riskLevel: 'HIGH' });

    renderWithIntl(
      <AtRiskDashboardView
        members={[memberA, memberB]}
        onUpdateStatus={vi.fn(async () => {})}
        onBulkAcknowledge={vi.fn(async () => ({ failed: 0, total: 0 }))}
        onHitlAction={onHitlAction}
      />,
    );

    const drawer = screen.getByTestId('ai-outreach-draft-panel');
    // Zero auto-send / zero mount fetch
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(within(drawer).getByRole('button', { name: 'Draft with AI' }));
    expect(await within(drawer).findByText('Completed 2 Skill Missions')).toBeVisible();
    expect(within(drawer).getByText('Last login 5 days ago')).toBeVisible();
    expect(within(drawer).getByText('The WorkforceAP Counselor Team')).toBeVisible();
    expect(within(drawer).getByText(/Verify Coursera sync/)).toBeVisible();
    expect(within(drawer).getByDisplayValue('Checking in on your next step')).toBeVisible();

    // Switch to Momentum re-drafts with mode='momentum'
    fireEvent.click(within(drawer).getByRole('button', { name: 'Switch to Momentum' }));
    expect(await within(drawer).findByDisplayValue('Great momentum this week!')).toBeVisible();
    const momentumCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/api/counselor/outreach-draft' && String(init?.body).includes('"momentum"'),
    );
    expect(momentumCall).toBeDefined();

    // Counselor edits text and clicks Approve & Send explicitly
    const textarea = within(drawer).getByLabelText('Message body');
    fireEvent.change(textarea, { target: { value: 'Edited momentum note for Alpha.' } });
    fireEvent.click(within(drawer).getByRole('button', { name: /Approve & Send/ }));
    expect(await within(drawer).findByText('Sent to the member counselor message thread.')).toBeVisible();

    const nudgeCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/counselor/nudge');
    expect(nudgeCall).toBeDefined();
    expect(JSON.parse(String(nudgeCall?.[1]?.body))).toEqual({
      memberId: 'user-Alpha',
      templateId: 'momentum_check_in',
      overrideBody: 'Edited momentum note for Alpha.',
    });

    // Snooze 7d triggers HITL callback
    fireEvent.click(within(drawer).getByRole('button', { name: 'Snooze 7d' }));
    await waitFor(() => expect(onHitlAction).toHaveBeenCalledWith('alert-Alpha', 'snooze_outreach', 'decision-Alpha'));

    // Switching row clears Alpha's draft so it cannot leak onto Beta
    fireEvent.click(screen.getByText('Beta@example.test'));
    expect(within(drawer).queryByDisplayValue('Edited momentum note for Alpha.')).toBeNull();
    expect(within(drawer).getByText(/Generate an evidence-backed outreach draft for/)).toBeVisible();
  });
});

describe('CounselorAiDraftButton (student detail)', () => {
  it('opens modal, drafts without auto-sending, copies, switches tone, sends explicitly, and closes on Escape', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/counselor/outreach-draft') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { mode?: string };
        return Response.json({
          ok: true,
          generatedBy: 'ai',
          attribution: { displayName: 'Jordan Counselor', isTeam: false },
          draft: {
            subject: `Subject (${body.mode})`,
            body: `Hello from ${body.mode} mode.`,
            recommendedMode: body.mode === 'auto' ? 'stuck_check_in' : body.mode,
            evidenceUsed: ['Active in Net+ Week 3'],
          },
        });
      }
      if (url === '/api/counselor/nudge') {
        return Response.json({ ok: true });
      }
      return Response.json({ error: 'unexpected' }, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<CounselorAiDraftButton memberId="member-123" memberName="Alex Rivera" />);
    const trigger = screen.getByRole('button', { name: 'Draft outreach with AI' });
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByDisplayValue('Hello from auto mode.')).toBeVisible();
    expect(within(dialog).getByText('Jordan Counselor')).toBeVisible();
    expect(within(dialog).getByText('Active in Net+ Week 3')).toBeVisible();
    // Never auto-send
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/counselor/nudge')).toBe(false);

    // Switch mode chip
    fireEvent.click(within(dialog).getByRole('button', { name: 'Momentum' }));
    expect(await within(dialog).findByDisplayValue('Hello from momentum mode.')).toBeVisible();

    // Copy draft
    fireEvent.click(within(dialog).getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Subject (momentum)\n\nHello from momentum mode.'));
    expect(await within(dialog).findByRole('button', { name: 'Copied' })).toBeVisible();

    // Explicit send
    fireEvent.click(within(dialog).getByRole('button', { name: 'Send via Counselor Message' }));
    expect(await within(dialog).findByText('Sent to the member counselor message thread.')).toBeVisible();
    const nudgeCall = fetchMock.mock.calls.find(([url]) => String(url) === '/api/counselor/nudge');
    expect(JSON.parse(String(nudgeCall?.[1]?.body))).toEqual({
      memberId: 'member-123',
      templateId: 'momentum_check_in',
      overrideBody: 'Hello from momentum mode.',
    });

    // Escape closes and restores focus
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(trigger).toHaveFocus();
  });
});
