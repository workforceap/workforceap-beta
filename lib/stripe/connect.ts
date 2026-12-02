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

/**
 * The live, unreversed transfer already sent for one placement, if any.
 * Stripe's idempotency key only dedupes for 24h; this is the source of truth
 * when our own `partner_payout_sent` row was never written. Transfers are
 * listed newest first, so recent payouts sit on the first page.
 */
export async function findExistingPayoutTransfer(
  destinationAccountId: string,
  match: { partnerId: string; placementId: string },
) {
  const stripe = getStripeConnect();
  const page = await stripe.transfers.list({ destination: destinationAccountId, limit: 100 });
  return page.data.find((t) =>
    !t.reversed
    && t.metadata?.placementId === match.placementId
    && t.metadata?.partnerId === match.partnerId,
  ) ?? null;
}

export async function retrieveConnectAccount(accountId: string) {
  const stripe = getStripeConnect();
  return stripe.accounts.retrieve(accountId);
}
