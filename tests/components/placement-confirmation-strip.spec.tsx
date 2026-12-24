import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as rtlRender, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import en from '@/messages/en.json';
import type { ReactNode } from 'react';

/**
 * Inspection of #2485: the strip promised "we log it ... and alert your
 * counselor" for every confirmation, but a repeat confirmation finds the
 * placement already on record and sends nothing new. The action now returns
 * the outcome and the strip says what actually happened for each case.
 */

const mocks = vi.hoisted(() => ({ confirmPlacement: vi.fn() }));
vi.mock('@/app/(portal)/dashboard/placementAction', () => ({ confirmPlacement: mocks.confirmPlacement }));

import Strip from '@/app/(portal)/dashboard/PlacementConfirmationStrip';

function render(ui: ReactNode) {
  return rtlRender(<NextIntlClientProvider locale="en" messages={en}>{ui}</NextIntlClientProvider>);
}

const HEX = /#[0-9a-fA-F]{3,8}\b/;
const inlineStyles = (root: HTMLElement) =>
  Array.from(root.querySelectorAll<HTMLElement>('[style]')).map((el) => el.getAttribute('style') ?? '').join('\n');

beforeEach(() => mocks.confirmPlacement.mockReset());
afterEach(cleanup);

async function confirmAcme(outcome: 'created' | 'unchanged' | 'reported_to_staff' | 'failed', offers = [{ id: 'o1', company: 'Acme' }]) {
  mocks.confirmPlacement.mockResolvedValue({ placementOutcome: outcome });
  const view = render(<Strip offers={offers} />);
  fireEvent.click(screen.getAllByRole('button', { name: /notify my team/ })[0]);
  const status = await screen.findByRole('status');
  return { ...view, status };
}

describe('PlacementConfirmationStrip tells the member what the confirmation did', () => {
  it('first confirmation: the placement was logged as reported and the counselor alerted', async () => {
    const { status } = await confirmAcme('created');
    expect(mocks.confirmPlacement).toHaveBeenCalledWith('o1');
    // Copy rule (round 3): no em dashes; the kicker reads "Placement logged: Acme", like the home row title.
    expect(status).toHaveTextContent(/Placement logged: Acme/);
    expect(status).toHaveTextContent(/logged as a placement you reported/i);
    expect(status).toHaveTextContent(/counselor has been alerted/i);
    expect(screen.queryByText(/Did you accept the role at Acme/)).toBeNull();
  });

  it('repeat confirmation: the placement is already on record and nothing new was sent', async () => {
    const { status } = await confirmAcme('unchanged');
    expect(status).toHaveTextContent(/Already on record/);
    expect(status).toHaveTextContent(/already on record from an earlier confirmation/i);
    expect(status).toHaveTextContent(/nothing new was sent to your counselor/i);
    expect(status).not.toHaveTextContent(/alerted/i);
    expect(status).not.toHaveTextContent(/we log it/i);
  });

  it('a job that differs from the placement on file: sent to the team, warn tone, never called already on record', async () => {
    const { status } = await confirmAcme('reported_to_staff');
    expect(status).toHaveTextContent(/Sent to your team: Acme/);
    expect(status).toHaveTextContent(/not logged automatically/i);
    expect(status).toHaveTextContent(/team has been told and will update your record/i);
    expect(status).not.toHaveTextContent(/already on record from an earlier/i);
    expect(status.className).toContain('wa-kit-tone--warn');
  });

  it('the row variant has a translated acknowledgement for every outcome', async () => {
    const ack = en.dashboard.home.placement.ack as Record<string, { title: string; body: string }>;
    for (const outcome of ['created', 'corroborated', 'unchanged', 'reported_to_staff', 'failed']) {
      expect(ack[outcome]?.title).toContain('{company}');
      expect(ack[outcome]?.body.length).toBeGreaterThan(0);
    }
    expect(ack.reported_to_staff.title).toBe('Sent to your team: {company}');
  });

  it('failed record write: the confirmation is saved and flagged, never called logged', async () => {
    const { status } = await confirmAcme('failed');
    expect(status).toHaveTextContent(/Saved for review/);
    expect(status).toHaveTextContent(/could not be logged automatically/i);
    expect(status).toHaveTextContent(/flagged for your team to review/i);
    expect(status).not.toHaveTextContent(/counselor has been alerted/i);
  });

  it('confirming one offer leaves the other offer question in place', async () => {
    await confirmAcme('created', [{ id: 'o1', company: 'Acme' }, { id: 'o2', company: 'Beta' }]);
    expect(screen.getByRole('status')).toHaveTextContent(/Acme/);
    expect(screen.getByText(/Did you accept the role at Beta/)).toBeInTheDocument();
    expect(screen.queryByText(/Did you accept the role at Acme/)).toBeNull();
  });

  it('preview-only row explains the disabled confirmation inside What happens next', () => {
    const { container } = render(<Strip offers={[{ id: 'o1', company: 'Acme' }]} variant="row" previewOnly />);
    const disclosure = container.querySelector('details')!;
    expect(disclosure).not.toHaveAttribute('open');
    expect(disclosure).toHaveTextContent(en.common.disclosures.previewActionUnavailable);
    expect(disclosure.querySelector('[role="note"]')).not.toBeNull();
    expect(screen.getAllByRole('button')[0]).toBeDisabled();
    expect(mocks.confirmPlacement).not.toHaveBeenCalled();
  });

  it('the acknowledgement is a kit card on --wa-* tokens with a lucide icon (WAP-194)', async () => {
    const { status } = await confirmAcme('unchanged');
    expect(status.className).toContain('wa-kit-card');
    expect(status.className).toContain('wa-kit-tone--ok');
    expect(status.className).toContain('wa-kit-tone-edge');
    expect(status.querySelector('.material-symbols-outlined')).toBeNull();
    expect(status.querySelector('.wa-kit-tone-icon svg.lucide')).not.toBeNull();
    const styles = inlineStyles(status.parentElement as HTMLElement);
    expect(styles).not.toMatch(HEX);
    expect(styles).not.toMatch(/rgba?\(/);
    expect(styles).not.toMatch(/var\(--color-/);
    expect(styles).toContain('color: var(--wa-success-dark)');
  });

  it('a failed record write is acknowledged in the warn tone, not the success one', async () => {
    const { status } = await confirmAcme('failed');
    expect(status.className).toContain('wa-kit-tone--warn');
    expect(inlineStyles(status)).toContain('color: var(--wa-gold-dark)');
  });

  it('the offer question is a kit card: lucide icon, --wa-* paints, kit pill buttons (WAP-194)', () => {
    const view = render(<Strip offers={[{ id: 'o1', company: 'Acme' }]} variant="kit" />);
    const card = view.container.querySelector('section')!.firstElementChild as HTMLElement;
    expect(card.className).toContain('wa-kit-card');
    expect(card.className).toContain('wa-kit-tone--ok');
    expect(view.container.querySelector('.material-symbols-outlined')).toBeNull();
    expect(card.querySelector('svg.lucide')).not.toBeNull();
    const styles = inlineStyles(view.container);
    expect(styles).not.toMatch(HEX);
    expect(styles).not.toMatch(/rgba?\(/);
    expect(styles).not.toMatch(/var\(--color-/);
    expect(screen.getByRole('button', { name: /notify my team/ }).className).toContain('wa-kit-cta');
    const later = screen.getByRole('button', { name: 'Not right now' });
    expect(later.className).toContain('wa-kit-cta');
    expect(later.className).toContain('wa-kit-cta--ghost');
  });

  it('legacy (default) keeps its own gutter; kit sits flush in the kit column and spaces stacked offers with a gap', () => {
    const offers = [{ id: 'o1', company: 'Acme' }, { id: 'o2', company: 'Beta' }];
    const legacy = render(<Strip offers={offers} />);
    const legacySection = legacy.container.querySelector('section') as HTMLElement;
    expect(legacySection.style.padding).toBe('0px 1.25rem');
    expect(legacySection.style.marginBottom).toBe('1.25rem');
    for (const card of Array.from(legacySection.children) as HTMLElement[]) expect(card.style.marginBottom).toBe('1rem');
    legacy.unmount();

    // WAP-188: on the kit home the column (wa-space-y-6) owns the inline edge and the gap to its neighbours.
    const kit = render(<Strip offers={offers} variant="kit" />);
    const kitSection = kit.container.querySelector('section') as HTMLElement;
    expect(kitSection.style.padding).toBe('');
    expect(kitSection.style.margin).toBe('');
    expect(kitSection.style.marginBottom).toBe('');
    expect(kitSection.style.display).toBe('grid');
    expect(kitSection.style.gap).toBe('1rem');
    const cards = Array.from(kitSection.children) as HTMLElement[];
    expect(cards).toHaveLength(2);
    for (const card of cards) expect(card.style.marginBottom).toBe('');
  });
});
