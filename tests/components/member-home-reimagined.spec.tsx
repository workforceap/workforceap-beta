import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextIntlClientProvider } from 'next-intl';
import messages from '@/messages/en.json';
import { MemberHomeKit } from '@/components/portal/kit/pages/member/MemberHomeKit';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/app/(portal)/dashboard/placementAction', () => ({ confirmPlacement: vi.fn() }));
vi.mock('@/app/(portal)/dashboard/first90DaysAction', () => ({ submitFirst90DaysCheckIn: vi.fn() }));

afterEach(cleanup);

function renderHome(props: Parameters<typeof MemberHomeKit>[0]) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <MemberHomeKit {...props} />
    </NextIntlClientProvider>,
  );
}

describe('MemberHomeKit reimagined brand layout', () => {
  it('promotes the Career Track hero above This week and renders the unified 4-step path to getting hired', () => {
    const { container } = renderHome({
      firstName: 'Olubodun',
      programTitle: 'Networking and Cybersecurity Professional Certificate (Net+, Sec+)',
      programStatus: 'In progress',
      coursePercent: 72,
      certModulesDone: 13,
      certModulesTotal: 18,
      nextLesson: 'Sound the Alarm: Detection and Response',
      nextLessonHref: '/dashboard/program?course=detection-and-response',
      courseraSync: { status: 'fresh', lastSyncedLabel: '12m ago' },
      advisor: {
        name: 'Jordan Ellis',
        firstName: 'Jordan',
        messagingHref: '/dashboard/messages',
      },
    });

    const mainChildren = Array.from(container.querySelectorAll('.wa-kit-home-grid__main > section'));
    expect(mainChildren[0]?.classList.contains('wa-kit-cert-path')).toBe(true);
    expect(screen.getByText(/Workforce Advancement Project · Career Track/)).toBeInTheDocument();
    expect(screen.getByText(/13 of 18 courses complete · Module 14 of 18/)).toBeInTheDocument();
    expect(screen.getByTestId('home-coursera-sync')).toHaveTextContent('Synced with Coursera 12m ago');
    expect(screen.getByTestId('home-learning-loop')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Your 4-step path to getting hired' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Explore missions/ })).toHaveAttribute('href', '/dashboard/missions');
    expect(screen.getByRole('link', { name: /Open AI Tools/ })).toHaveAttribute('href', '/dashboard/ai-tools');
    expect(screen.getByText(/Message Jordan anytime in Counselor Chat/)).toBeInTheDocument();
  });

  it('omits closed-loop journey when no program is enrolled', () => {
    renderHome({ firstName: 'NewMember' });
    expect(screen.queryByTestId('home-learning-loop')).toBeNull();
  });
});
