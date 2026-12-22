import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  transfersList: vi.fn(),
}));

vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({ transfers: { list: mocks.transfersList } }),
}));

import { findExistingPayoutTransfer } from '@/lib/stripe/connect';

const DESTINATION = 'acct_partner_1';
const PARTNER = 'partner-1';
const MATCH = { placementId: 'placement-1', placementCreatedAt: new Date('2026-03-10T12:00:00Z') };
// One day before the placement row existed, in Stripe's epoch seconds.
const CREATED = { gte: Date.parse('2026-03-09T12:00:00Z') / 1000 };

function transfer(id: string, overrides: { reversed?: boolean; partnerId?: string; placementId?: string } = {}) {
  return {
    id,
    reversed: overrides.reversed ?? false,
    metadata: {
      partnerId: overrides.partnerId ?? PARTNER,
      placementId: overrides.placementId ?? MATCH.placementId,
    },
  };
}

function page(data: ReturnType<typeof transfer>[], hasMore = false) {
  return { data, has_more: hasMore };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('findExistingPayoutTransfer', () => {
  it('lists the destination first, then the platform, both only since the placement existed', async () => {
    mocks.transfersList.mockResolvedValue(page([]));
    await findExistingPayoutTransfer(DESTINATION, MATCH);
    expect(mocks.transfersList).toHaveBeenNthCalledWith(1, { destination: DESTINATION, created: CREATED, limit: 100 });
    expect(mocks.transfersList).toHaveBeenNthCalledWith(2, { created: CREATED, limit: 100 });
  });

  it('returns null when neither the destination nor the platform has a live placement transfer', async () => {
    mocks.transfersList.mockResolvedValue(page([]));
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBeNull();
  });

  it('ignores a reversed transfer for the same placement', async () => {
    mocks.transfersList
      .mockResolvedValueOnce(page([transfer('tr_reversed', { reversed: true })]))
      .mockResolvedValueOnce(page([]));
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBeNull();
  });

  it('treats a live transfer for the same placement as paid even when metadata names another partner', async () => {
    const sibling = transfer('tr_other_partner', { partnerId: 'partner-2' });
    mocks.transfersList.mockResolvedValueOnce(page([sibling]));
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBe(sibling);
    expect(mocks.transfersList).toHaveBeenCalledTimes(1);
  });

  it('ignores a transfer for a different placement', async () => {
    mocks.transfersList
      .mockResolvedValueOnce(page([transfer('tr_other_placement', { placementId: 'placement-2' })]))
      .mockResolvedValueOnce(page([]));
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBeNull();
  });

  it('returns the live matching transfer past reversed and other-placement rows', async () => {
    const live = transfer('tr_live');
    mocks.transfersList.mockResolvedValueOnce(page([
      transfer('tr_reversed', { reversed: true }),
      transfer('tr_other_placement', { placementId: 'placement-2' }),
      live,
    ]));
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBe(live);
    expect(mocks.transfersList).toHaveBeenCalledTimes(1);
  });

  it('finds a sibling partner transfer on the platform after the destination miss', async () => {
    const sibling = transfer('tr_partner_b', { partnerId: 'partner-2' });
    mocks.transfersList
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page([
        transfer('tr_other_placement', { placementId: 'placement-2' }),
        sibling,
      ]));
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBe(sibling);
  });

  it('walks a second platform page to find the live placement transfer', async () => {
    const live = transfer('tr_page2', { partnerId: 'partner-2' });
    const page1 = Array.from({ length: 100 }, (_, i) =>
      transfer(`tr_other_${i}`, { placementId: `placement-other-${i}` }),
    );
    mocks.transfersList
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce(page(page1, true))
      .mockResolvedValueOnce(page([live]));
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBe(live);
    expect(mocks.transfersList).toHaveBeenNthCalledWith(3, {
      created: CREATED,
      limit: 100,
      starting_after: 'tr_other_99',
    });
  });

  it('throws when a platform page continues without a cursor', async () => {
    mocks.transfersList
      .mockResolvedValueOnce(page([]))
      .mockResolvedValueOnce({ data: [], has_more: true });
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).rejects.toThrow(
      'Stripe transfer list continued without a pagination cursor',
    );
  });

  it('throws when the platform scan cannot finish', async () => {
    const filler = Array.from({ length: 100 }, (_, i) =>
      transfer(`tr_scan_${i}`, { placementId: `placement-scan-${i}` }),
    );
    mocks.transfersList.mockImplementation(async (args: { destination?: string; starting_after?: string }) => {
      if (args.destination) return page([]);
      return page(filler, true);
    });
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).rejects.toThrow(
      'Stripe transfer scan for an existing placement payout did not finish',
    );
    expect(mocks.transfersList).toHaveBeenCalledTimes(51);
  });
});
