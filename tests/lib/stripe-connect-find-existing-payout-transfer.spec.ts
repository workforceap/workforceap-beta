import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  transfersList: vi.fn(),
}));

vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({ transfers: { list: mocks.transfersList } }),
}));

import {
  findExistingPayoutTransfer,
  PAYOUT_TRANSFER_LIST_PAGE_SIZE,
  PAYOUT_TRANSFER_SCAN_MAX_PAGES,
} from '@/lib/stripe/connect';

const DESTINATION = 'acct_partner_1';
const MATCH = { partnerId: 'partner-1', placementId: 'placement-1' };

function transfer(id: string, overrides: { reversed?: boolean; partnerId?: string; placementId?: string } = {}) {
  return {
    id,
    reversed: overrides.reversed ?? false,
    metadata: {
      partnerId: overrides.partnerId ?? MATCH.partnerId,
      placementId: overrides.placementId ?? MATCH.placementId,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('findExistingPayoutTransfer', () => {
  it('lists destination transfers a page at a time', async () => {
    mocks.transfersList.mockResolvedValue({ data: [], has_more: false });
    await findExistingPayoutTransfer(DESTINATION, MATCH);
    expect(mocks.transfersList).toHaveBeenCalledTimes(1);
    expect(mocks.transfersList).toHaveBeenCalledWith({
      destination: DESTINATION,
      limit: PAYOUT_TRANSFER_LIST_PAGE_SIZE,
    });
  });

  it('returns null when the destination has no transfers', async () => {
    mocks.transfersList.mockResolvedValue({ data: [] });
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBeNull();
  });

  it('ignores a reversed transfer for the same partner and placement', async () => {
    mocks.transfersList.mockResolvedValue({ data: [transfer('tr_reversed', { reversed: true })] });
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBeNull();
  });

  it('ignores a transfer for the same placement but a different partner', async () => {
    mocks.transfersList.mockResolvedValue({ data: [transfer('tr_other_partner', { partnerId: 'partner-2' })] });
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBeNull();
  });

  it('ignores a transfer for the same partner but a different placement', async () => {
    mocks.transfersList.mockResolvedValue({ data: [transfer('tr_other_placement', { placementId: 'placement-2' })] });
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBeNull();
  });

  it('returns the live matching transfer past reversed and foreign ones', async () => {
    const live = transfer('tr_live');
    mocks.transfersList.mockResolvedValue({
      data: [
        transfer('tr_reversed', { reversed: true }),
        transfer('tr_other_partner', { partnerId: 'partner-2' }),
        live,
      ],
    });
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBe(live);
  });

  it('walks later pages and returns a live match past the newest 100', async () => {
    const live = transfer('tr_older');
    mocks.transfersList
      .mockResolvedValueOnce({
        data: [transfer('tr_recent', { placementId: 'placement-2' })],
        has_more: true,
      })
      .mockResolvedValueOnce({ data: [live], has_more: false });
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).resolves.toBe(live);
    expect(mocks.transfersList).toHaveBeenNthCalledWith(2, {
      destination: DESTINATION,
      limit: PAYOUT_TRANSFER_LIST_PAGE_SIZE,
      starting_after: 'tr_recent',
    });
  });

  it('throws when the destination list cannot be finished', async () => {
    mocks.transfersList.mockImplementation(async () => {
      const page = mocks.transfersList.mock.calls.length;
      return {
        data: [transfer(`tr_page_${page}`, { placementId: `other-${page}` })],
        has_more: true,
      };
    });
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).rejects.toThrow(
      /finish scanning Stripe transfers/,
    );
    expect(mocks.transfersList).toHaveBeenCalledTimes(PAYOUT_TRANSFER_SCAN_MAX_PAGES);
  });

  it('throws when Stripe reports more pages without a cursor', async () => {
    mocks.transfersList.mockResolvedValue({ data: [], has_more: true });
    await expect(findExistingPayoutTransfer(DESTINATION, MATCH)).rejects.toThrow(
      /more pages without a cursor/,
    );
  });
});
