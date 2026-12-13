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

const TRANSFER_LIST_PAGE_SIZE = 100;
const TRANSFER_SCAN_MAX_PAGES = 50;

type StripeConnect = ReturnType<typeof getStripeConnect>;
type StripeTransfer = Awaited<ReturnType<StripeConnect['transfers']['list']>>['data'][number];

function isLivePlacementPayout(transfer: StripeTransfer, placementId: string): boolean {
  return !transfer.reversed && transfer.metadata?.placementId === placementId;
}

/**
 * Walk Stripe transfer pages until a live placement match appears or the list
 * ends. Throw if pagination claims more pages without a cursor, or the scan
 * hits the page cap: the payout route must not mint a second transfer.
 */
async function findLivePlacementPayoutInTransferList(
  stripe: StripeConnect,
  placementId: string,
  params: { destination?: string } = {},
): Promise<StripeTransfer | null> {
  let startingAfter: string | undefined;
  for (let page = 0; page < TRANSFER_SCAN_MAX_PAGES; page += 1) {
    const listed = await stripe.transfers.list({
      ...params,
      limit: TRANSFER_LIST_PAGE_SIZE,
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    const hit = listed.data.find((transfer) => isLivePlacementPayout(transfer, placementId));
    if (hit) return hit;
    if (!listed.has_more) return null;
    const cursor = listed.data.at(-1)?.id;
    if (!cursor) {
      throw new Error('Stripe transfer list continued without a pagination cursor');
    }
    startingAfter = cursor;
  }
  throw new Error('Stripe transfer scan for an existing placement payout did not finish');
}

/**
 * The live, unreversed transfer already sent for one placement, if any.
 * Stripe's idempotency key only dedupes for 24h; this is the source of truth
 * when our own `partner_payout_sent` row was never written.
 *
 * Eligibility is one bounty per placement. Matching on `partnerId` used to
 * miss a sibling referral's Connect transfer after a lost ledger write, so
 * a later Pay on the other partner minted a second transfer.
 */
export async function findExistingPayoutTransfer(
  destinationAccountId: string,
  match: { partnerId: string; placementId: string },
) {
  const stripe = getStripeConnect();
  const onDestination = await findLivePlacementPayoutInTransferList(
    stripe,
    match.placementId,
    { destination: destinationAccountId },
  );
  if (onDestination) return onDestination;
  return findLivePlacementPayoutInTransferList(stripe, match.placementId);
}

export async function retrieveConnectAccount(accountId: string) {
  const stripe = getStripeConnect();
  return stripe.accounts.retrieve(accountId);
}
