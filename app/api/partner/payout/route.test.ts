import test from 'node:test';
import assert from 'node:assert/strict';

import { buildPartnerPayoutIdempotencyKey } from '@/lib/partner/partnerPayout';

test('buildPartnerPayoutIdempotencyKey is stable across minute buckets', () => {
  const placementId = '22222222-2222-4222-8222-222222222222';

  const originalNow = Date.now;
  try {
    Date.now = () => new Date('2026-05-30T14:53:00.000Z').getTime();
    const firstKey = buildPartnerPayoutIdempotencyKey(placementId);

    Date.now = () => new Date('2026-05-30T14:55:00.000Z').getTime();
    const secondKey = buildPartnerPayoutIdempotencyKey(placementId);

    assert.equal(firstKey, 'partner-payout:22222222-2222-4222-8222-222222222222');
    assert.equal(secondKey, firstKey);
  } finally {
    Date.now = originalNow;
  }
});
