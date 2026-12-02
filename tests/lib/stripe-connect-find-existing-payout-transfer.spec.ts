import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  transfersList: vi.fn(),
}));

vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({ transfers: { list: mocks.transfersList } }),
}));

import { findExistingPayoutTransfer } from '@/lib/stripe/connect';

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
  it('lists the newest 100 transfers for the destination account', async () => {
    mocks.transfersList.mockResolvedValue({ data: [] });
    await findExistingPayoutTransfer(DESTINATION, MATCH);
    expect(mocks.transfersList).toHaveBeenCalledTimes(1);
    expect(mocks.transfersList).toHaveBeenCalledWith({ destination: DESTINATION, limit: 100 });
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
});
