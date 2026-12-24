/**
 * USD paid per verified placement shown on the partner referral dashboard.
 * Configurable via env when agreements differ by deployment.
 */
/** True when the per-placement rate comes from env, not the built-in $500 fallback. */
export function isPartnerPlacementPayoutRateConfigured(): boolean {
  const raw =
    process.env.PARTNER_PLACEMENT_PAYOUT_USD ?? process.env.NEXT_PUBLIC_PARTNER_PLACEMENT_PAYOUT_USD;
  const n = raw != null && raw !== '' ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0;
}

export function getPartnerPlacementPayoutUsd(): number {
  const raw =
    process.env.PARTNER_PLACEMENT_PAYOUT_USD ?? process.env.NEXT_PUBLIC_PARTNER_PLACEMENT_PAYOUT_USD;
  const n = raw != null && raw !== '' ? Number(raw) : NaN;
  if (Number.isFinite(n) && n >= 0) return n;
  return 500;
}

/**
 * One key per placement, not per partner. A placement earns one bounty, and two
 * admins can pay different referral partners for it in the same instant, before
 * either transfer is visible. Stripe then refuses the second request, because
 * its destination does not match the first request made with this key.
 */
export function buildPartnerPayoutIdempotencyKey(placementId: string) {
  return `partner-payout:${placementId}`;
}
