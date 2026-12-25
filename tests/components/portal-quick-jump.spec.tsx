import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const pushMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}));

import PortalQuickJump from '@/components/portal/PortalQuickJump';
import {
  COUNSELOR_PORTAL_NAV_ITEMS,
  EMPLOYER_PORTAL_NAV_ITEMS,
  MEMBER_PORTAL_NAV_ITEMS,
  PARTNER_PORTAL_NAV_ITEMS,
} from '@/lib/nav/portalNav';

afterEach(() => {
  cleanup();
  pushMock.mockReset();
});

describe('PortalQuickJump human-readable descriptions', () => {
  it.each([
    ['member', MEMBER_PORTAL_NAV_ITEMS, 'AI Resume Studio'] as const,
    ['counselor', COUNSELOR_PORTAL_NAV_ITEMS, 'At-Risk & AI Co-Pilot Triage'] as const,
    ['partner', PARTNER_PORTAL_NAV_ITEMS, 'Referred Members Roster'] as const,
    ['employer', EMPLOYER_PORTAL_NAV_ITEMS, 'Post a New Role'] as const,
  ])('never displays raw URL paths as sublabels for %s destinations and navigates cleanly', (role, navItems, expectedShortcut) => {
    render(
      <PortalQuickJump
        portalRole={role}
        navItems={navItems}
        translateLabel={(label) => label}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /Quick jump/i }));
    expect(screen.getByText(expectedShortcut)).toBeInTheDocument();

    const dialog = screen.getByRole('dialog', { name: 'Quick jump' });
    const options = screen.getAllByRole('option');
    expect(options.length).toBeGreaterThanOrEqual(navItems.length);

    const text = dialog.textContent ?? '';
    // None of the raw route paths (e.g. /dashboard/program, /counselor/today) should ever appear visibly in the palette UI.
    expect(text).not.toMatch(/\/(dashboard|counselor|partner|employer)(\/|\b)/);
    expect(text).not.toMatch(/https?:\/\//i);

    fireEvent.click(options[0]!);
    expect(pushMock).toHaveBeenCalledTimes(1);
    expect(pushMock.mock.calls[0]?.[0]).toMatch(/^\//);
  });
});
