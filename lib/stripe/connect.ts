import { getStripe } from './client';

export function getStripeConnect() {
  return getStripe();
}

export async function createConnectAccount(partnerId: string, email: string) {
  const stripe = getStripeConnect();
  const account = await stripe.accounts.create({
    type: 'express',
    country: 'US',
    email,
    capabilities: {
      transfers: { requested: true },
    },
    metadata: { partnerId },
  });
  return account;
}

export async function createAccountLink(accountId: string, refreshUrl: string, returnUrl: string) {
  const stripe = getStripeConnect();
  const link = await stripe.accountLinks.create({
    account: accountId,
    refresh_url: refreshUrl,
    return_url: returnUrl,
    type: 'account_onboarding',
  });
  return link;
}

export async function createPayoutTransfer(
  amountCents: number,
  destinationAccountId: string,
  metadata: Record<string, string> = {},
  idempotencyKey?: string
) {
  const stripe = getStripeConnect();
  const transfer = await stripe.transfers.create(
    {
      amount: amountCents,
      currency: 'usd',
      destination: destinationAccountId,
      metadata,
    },
    { idempotencyKey }
  );
  return transfer;
}

/** Stripe `transfers.list` page size. Matching a placement may require later pages. */
export const PAYOUT_TRANSFER_LIST_PAGE_SIZE = 100;
/**
 * Upper bound on pages walked for one placement. Hitting this with `has_more`
 * still true is a scan failure: the payout route must not mint a second transfer.
 */
export const PAYOUT_TRANSFER_SCAN_MAX_PAGES = 50;

function isMatchingLivePayoutTransfer(
  transfer: { reversed?: boolean | null; metadata?: Record<string, string> | null },
  match: { partnerId: string; placementId: string },
): boolean {
  return !transfer.reversed
    && transfer.metadata?.placementId === match.placementId
    && transfer.metadata?.partnerId === match.partnerId;
}

/**
 * The live, unreversed transfer already sent for one placement, if any.
 * Stripe's idempotency key only dedupes for 24h; this is the source of truth
 * when our own `partner_payout_sent` row was never written. Walk every
 * destination page — a retry after 100 newer transfers would otherwise miss
 * the original and pay again. Throw if the list cannot be finished.
 */
export async function findExistingPayoutTransfer(
  destinationAccountId: string,
  match: { partnerId: string; placementId: string },
) {
  const stripe = getStripeConnect();
  let startingAfter: string | undefined;
  for (let page = 0; page < PAYOUT_TRANSFER_SCAN_MAX_PAGES; page++) {
    const result = await stripe.transfers.list({
      destination: destinationAccountId,
      limit: PAYOUT_TRANSFER_LIST_PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    const found = result.data.find((transfer) => isMatchingLivePayoutTransfer(transfer, match));
    if (found) return found;
    if (!result.has_more) return null;
    const lastId = result.data[result.data.length - 1]?.id;
    if (!lastId) {
      throw new Error('Stripe transfer list reported more pages without a cursor');
    }
    startingAfter = lastId;
  }
  throw new Error(
    `Could not finish scanning Stripe transfers for an existing payout on ${destinationAccountId}`,
  );
}

export async function retrieveConnectAccount(accountId: string) {
  const stripe = getStripeConnect();
  return stripe.accounts.retrieve(accountId);
}
