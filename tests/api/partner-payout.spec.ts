import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── Mocks ───
vi.mock('next/server', () => {
  class MockNextRequest extends Request {
    get nextUrl() {
      return new URL(this.url);
    }
  }
  return {
    NextRequest: MockNextRequest,
    NextResponse: {
      json: (body: unknown, init?: ResponseInit) =>
        new Response(JSON.stringify(body), {
          ...init,
          headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
        }),
    },
  };
});

vi.mock('next/headers', () => ({
  cookies: vi.fn(() => ({ get: vi.fn(), getAll: vi.fn(() => []), set: vi.fn() })),
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(async () => ({ userId: null, orgId: null, role: 'anonymous' })),
  getUser: vi.fn(),
}));

vi.mock('@/lib/auth/roles', () => ({
  isSuperAdmin: vi.fn(() => Promise.resolve(false)),
  requireAdmin: vi.fn(),
  getPartnerForUser: vi.fn(),
}));

vi.mock('@/lib/db/prisma', () => {
  const partner = { findUnique: vi.fn(), update: vi.fn() };
  const placementRecord = { findFirst: vi.fn() };
  const memberEvent = { create: vi.fn(async () => ({})) };
  return { prisma: { $transaction: vi.fn(async (arg: any) => { const { prisma } = await import('@/lib/db/prisma'); return typeof arg === 'function' ? arg(prisma) : Promise.all(arg); }), partner, placementRecord, memberEvent } };
});

vi.mock('@/lib/stripe/connect', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/stripe/connect')>()),
  createPayoutTransfer: vi.fn(),
  findExistingPayoutTransfer: vi.fn(async () => null),
  createConnectAccount: vi.fn(),
  createAccountLink: vi.fn(),
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn(async (_orgId: string, fn: (db: unknown) => Promise<unknown>) => {
    const { prisma } = await import('@/lib/db/prisma');
    return fn(prisma);
  }),
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: vi.fn(),
}));

vi.mock('@/lib/partner/partnerPayout', () => ({
  getPartnerPlacementPayoutUsd: vi.fn(() => 500),
  buildPartnerPayoutIdempotencyKey: vi.fn((placementId: string) => `partner-payout:${placementId}`),
}));

vi.mock('@/lib/audit', () => ({ auditLog: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: vi.fn(async () => undefined) }));

// ─── Imports after mocks ───
import { POST as payoutPost } from '@/app/api/partner/payout/route';
import { POST as connectPost } from '@/app/api/partner/connect/route';
import { getUser } from '@/lib/auth/server';
import { requireAdmin, getPartnerForUser } from '@/lib/auth/roles';
import { prisma } from '@/lib/db/prisma';
import { withTenantScope } from '@/lib/tenant/withTenantScope';
import { createPayoutTransfer, findExistingPayoutTransfer, createConnectAccount, createAccountLink } from '@/lib/stripe/connect';
import { getActorOrganizationId } from '@/lib/tenant/organization';
import { getPartnerPlacementPayoutUsd } from '@/lib/partner/partnerPayout';
import { NextRequest } from 'next/server';

const UUIDS = {
  partner: '550e8400-e29b-41d4-a716-446655440001',
  partner2: '550e8400-e29b-41d4-a716-446655440002',
  placement: '550e8400-e29b-41d4-a716-446655440003',
  placement2: '550e8400-e29b-41d4-a716-446655440004',
  user: '550e8400-e29b-41d4-a716-446655440005',
  admin: '550e8400-e29b-41d4-a716-446655440006',
  org: '550e8400-e29b-41d4-a716-446655440007',
};

// ─────────────────────────────────────────────
// POST /api/partner/payout
// ─────────────────────────────────────────────
describe('POST /api/partner/payout', () => {
  const makeRequest = (body: Record<string, unknown>) =>
    new NextRequest('http://localhost:3000/api/partner/payout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(findExistingPayoutTransfer).mockResolvedValue(null);
    vi.mocked(prisma.memberEvent.create).mockResolvedValue({} as any);
  });

  it('returns 401 when user is not authenticated', async () => {
    vi.mocked(getUser).mockResolvedValue(null as any);

    const res = await payoutPost(makeRequest({ partnerId: UUIDS.partner, placementId: UUIDS.placement }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('returns 403 when user is not an admin', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.user } as any);
    vi.mocked(requireAdmin).mockRejectedValue(new Error('Forbidden'));

    const res = await payoutPost(makeRequest({ partnerId: UUIDS.partner, placementId: UUIDS.placement }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden: admin access required' });
  });

  it('returns 400 for invalid body (missing placementId)', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.admin } as any);
    vi.mocked(requireAdmin).mockResolvedValue(undefined);
    vi.mocked(getActorOrganizationId).mockResolvedValue(UUIDS.org);

    const res = await payoutPost(makeRequest({ partnerId: UUIDS.partner }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/placementId|Required/);
  });

  it('returns 400 when partner has no Stripe Connect account', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.admin } as any);
    vi.mocked(requireAdmin).mockResolvedValue(undefined);
    vi.mocked(getActorOrganizationId).mockResolvedValue(UUIDS.org);
    vi.mocked(prisma.partner.findUnique).mockResolvedValue({
      stripeConnectId: null,
      stripeConnectStatus: null,
      name: 'Partner A',
      partnerType: 'referral',
    } as any);

    const res = await payoutPost(makeRequest({ partnerId: UUIDS.partner, placementId: UUIDS.placement }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Partner has no connected Stripe account' });
  });

  it('returns 400 when partner Stripe account is not active', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.admin } as any);
    vi.mocked(requireAdmin).mockResolvedValue(undefined);
    vi.mocked(getActorOrganizationId).mockResolvedValue(UUIDS.org);
    vi.mocked(prisma.partner.findUnique).mockResolvedValue({
      stripeConnectId: 'acct_pending',
      stripeConnectStatus: 'pending',
      name: 'Partner B',
      partnerType: 'referral',
    } as any);

    const res = await payoutPost(makeRequest({ partnerId: UUIDS.partner, placementId: UUIDS.placement }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Partner Stripe account is not active' });
  });

  it('creates a $500 Stripe Connect transfer for a valid request', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.admin } as any);
    vi.mocked(requireAdmin).mockResolvedValue(undefined);
    vi.mocked(getActorOrganizationId).mockResolvedValue(UUIDS.org);
    vi.mocked(getPartnerPlacementPayoutUsd).mockReturnValue(500);
    vi.mocked(prisma.partner.findUnique).mockResolvedValue({
      stripeConnectId: 'acct_active',
      stripeConnectStatus: 'active',
      name: 'Partner C',
      partnerType: 'referral',
    } as any);
    vi.mocked(prisma.placementRecord.findFirst).mockResolvedValue({
      id: UUIDS.placement,
      userId: UUIDS.user,
      placedAt: new Date('2026-01-01'),
      createdAt: new Date('2026-01-02'),
      startDateVerified: true,
      user: { memberEvents: [] },
    } as any);
    vi.mocked(createPayoutTransfer).mockResolvedValue({ id: 'tr_123' } as any);

    const res = await payoutPost(makeRequest({ partnerId: UUIDS.partner, placementId: UUIDS.placement }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.transferId).toBe('tr_123');
    expect(body.amount).toBe(500);

    expect(createPayoutTransfer).toHaveBeenCalledWith(
      500_00,
      'acct_active',
      expect.objectContaining({
        partnerId: UUIDS.partner,
        placementId: UUIDS.placement,
        triggeredBy: UUIDS.admin,
      }),
      `partner-payout:${UUIDS.placement}`
    );
  });

  it('uses env-configured payout amount when set', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.admin } as any);
    vi.mocked(requireAdmin).mockResolvedValue(undefined);
    vi.mocked(getActorOrganizationId).mockResolvedValue(UUIDS.org);
    vi.mocked(getPartnerPlacementPayoutUsd).mockReturnValue(750);
    vi.mocked(prisma.partner.findUnique).mockResolvedValue({
      stripeConnectId: 'acct_active',
      stripeConnectStatus: 'active',
      name: 'Partner D',
      partnerType: 'referral',
    } as any);
    vi.mocked(prisma.placementRecord.findFirst).mockResolvedValue({
      id: UUIDS.placement2,
      userId: UUIDS.user,
      placedAt: new Date('2026-01-01'),
      createdAt: new Date('2026-01-02'),
      startDateVerified: true,
      user: { memberEvents: [] },
    } as any);
    vi.mocked(createPayoutTransfer).mockResolvedValue({ id: 'tr_456' } as any);

    const res = await payoutPost(makeRequest({ partnerId: UUIDS.partner2, placementId: UUIDS.placement2 }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.amount).toBe(750);

    expect(createPayoutTransfer).toHaveBeenCalledWith(
      750_00,
      'acct_active',
      expect.any(Object),
      `partner-payout:${UUIDS.placement2}`
    );
  });

  it('returns 500 on unexpected Stripe transfer error', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.admin } as any);
    vi.mocked(requireAdmin).mockResolvedValue(undefined);
    vi.mocked(getActorOrganizationId).mockResolvedValue(UUIDS.org);
    vi.mocked(prisma.partner.findUnique).mockResolvedValue({
      stripeConnectId: 'acct_active',
      stripeConnectStatus: 'active',
      name: 'Partner E',
      partnerType: 'referral',
    } as any);
    vi.mocked(prisma.placementRecord.findFirst).mockResolvedValue({
      id: UUIDS.placement,
      userId: UUIDS.user,
      placedAt: new Date('2026-01-01'),
      createdAt: new Date('2026-01-02'),
      startDateVerified: true,
      user: { memberEvents: [] },
    } as any);
    vi.mocked(createPayoutTransfer).mockRejectedValue(new Error('Transfer declined'));

    const res = await payoutPost(makeRequest({ partnerId: UUIDS.partner, placementId: UUIDS.placement }));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('POST /api/partner/payout double-pay protection', () => {
  const makeRequest = () =>
    new NextRequest('http://localhost:3000/api/partner/payout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ partnerId: UUIDS.partner, placementId: UUIDS.placement }),
    });
  const eventNames = () => vi.mocked(prisma.memberEvent.create).mock.calls.map((c: any[]) => c[0].data.eventName);
  const withEvents = (memberEvents: Array<{ id: string; eventName: string; createdAt: Date }>) =>
    vi.mocked(prisma.placementRecord.findFirst).mockResolvedValue({
      id: UUIDS.placement,
      userId: UUIDS.user,
      placedAt: new Date('2026-01-01'),
      createdAt: new Date('2026-01-02'),
      startDateVerified: true,
      user: { memberEvents },
    } as any);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.admin } as any);
    vi.mocked(requireAdmin).mockResolvedValue(undefined);
    vi.mocked(getActorOrganizationId).mockResolvedValue(UUIDS.org);
    vi.mocked(getPartnerPlacementPayoutUsd).mockReturnValue(500);
    vi.mocked(prisma.partner.findUnique).mockResolvedValue({
      stripeConnectId: 'acct_active', stripeConnectStatus: 'active', name: 'Partner', partnerType: 'referral',
    } as any);
    vi.mocked(findExistingPayoutTransfer).mockResolvedValue(null);
    vi.mocked(prisma.memberEvent.create).mockResolvedValue({} as any);
    vi.mocked(createPayoutTransfer).mockResolvedValue({ id: 'tr_new' } as any);
    withEvents([]);
  });

  it('reads both payout events for the placement', async () => {
    await payoutPost(makeRequest());
    const userSelect = (vi.mocked(prisma.placementRecord.findFirst).mock.calls[0][0] as any).select.user;
    expect(userSelect.select.memberEvents.where).toEqual({
      eventName: { in: ['partner_payout_sent', 'PARTNER_PAYOUT_SENT', 'partner_payout_initiated'] },
      entityType: 'PlacementRecord',
      entityId: UUIDS.placement,
    });
    expect(userSelect.select.memberEvents.select).toEqual({ id: true, eventName: true, createdAt: true });
  });

  it('records partner_payout_initiated before moving money, then partner_payout_sent', async () => {
    const order: string[] = [];
    vi.mocked(prisma.memberEvent.create).mockImplementation((async (args: any) => { order.push(args.data.eventName); return {}; }) as any);
    vi.mocked(createPayoutTransfer).mockImplementation((async () => { order.push('transfer'); return { id: 'tr_new' }; }) as any);
    const res = await payoutPost(makeRequest());
    expect(res.status).toBe(200);
    expect(order).toEqual(['partner_payout_initiated', 'transfer', 'partner_payout_sent']);
    expect(findExistingPayoutTransfer).toHaveBeenCalledWith('acct_active', {
      placementId: UUIDS.placement,
      placementCreatedAt: new Date('2026-01-02'),
    });
    const sent = vi.mocked(prisma.memberEvent.create).mock.calls[1][0] as any;
    expect(sent.data.metadata).toMatchObject({ transferId: 'tr_new', amountCents: 50_000 });
  });

  it('does not move money when the initiated row cannot be written', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(prisma.memberEvent.create).mockRejectedValue(new Error('db down'));
    const res = await payoutPost(makeRequest());
    expect(res.status).toBe(500);
    expect(createPayoutTransfer).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('returns 200 with the transfer when partner_payout_sent fails twice after the transfer', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(prisma.memberEvent.create)
      .mockResolvedValueOnce({} as any)
      .mockRejectedValueOnce(new Error('db blip'))
      .mockRejectedValueOnce(new Error('db still down'));
    const res = await payoutPost(makeRequest());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ transferId: 'tr_new', amount: 500 });
    expect(eventNames()).toEqual(['partner_payout_initiated', 'partner_payout_sent', 'partner_payout_sent']);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('partner_payout_sent was not recorded'),
      expect.objectContaining({ transferId: 'tr_new', placementId: UUIDS.placement }),
    );
    error.mockRestore();
  });

  it('retries partner_payout_sent once and succeeds on the second write', async () => {
    vi.mocked(prisma.memberEvent.create)
      .mockResolvedValueOnce({} as any)
      .mockRejectedValueOnce(new Error('db blip'))
      .mockResolvedValueOnce({} as any);
    const res = await payoutPost(makeRequest());
    expect(res.status).toBe(200);
    expect(eventNames()).toEqual(['partner_payout_initiated', 'partner_payout_sent', 'partner_payout_sent']);
  });

  it('reconciles a >24h retry through Stripe: 409, backfills sent, no new transfer', async () => {
    withEvents([
      { id: 'ev-init', eventName: 'partner_payout_initiated', createdAt: new Date(Date.now() - 26 * 60 * 60_000) },
    ]);
    vi.mocked(findExistingPayoutTransfer).mockResolvedValue({ id: 'tr_old' } as any);
    const res = await payoutPost(makeRequest());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Payout already sent for this placement' });
    expect(createPayoutTransfer).not.toHaveBeenCalled();
    expect(eventNames()).toEqual(['partner_payout_sent']);
    expect((vi.mocked(prisma.memberEvent.create).mock.calls[0][0] as any).data.metadata)
      .toMatchObject({ transferId: 'tr_old', reconciledFromStripe: true });
  });

  it('refuses to pay when Stripe already holds this placement for a sibling partner', async () => {
    vi.mocked(findExistingPayoutTransfer).mockResolvedValue({
      id: 'tr_partner_a',
      amount: 12_345,
      metadata: { partnerId: 'partner-a', placementId: UUIDS.placement },
    } as any);
    const res = await payoutPost(makeRequest());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Payout already sent for this placement' });
    expect(createPayoutTransfer).not.toHaveBeenCalled();
    expect((vi.mocked(prisma.memberEvent.create).mock.calls[0][0] as any).data.metadata)
      .toMatchObject({
        // The partner dashboard shows history by this id: the paid sibling, not the requester.
        partnerId: 'partner-a',
        amountCents: 12_345,
        transferId: 'tr_partner_a',
        reconciledFromStripe: true,
      });
  });

  it('pays once when two admins pay different partners for one placement at the same moment', async () => {
    // The shared mock imports prisma lazily, which vitest does not mock reliably for parallel calls.
    vi.mocked(withTenantScope).mockImplementation((async (_orgId: string, fn: (db: unknown) => unknown) => fn(prisma)) as any);
    // Stripe's contract: the first request under a key wins; a request with other parameters is refused.
    const paid = new Map<string, string>();
    vi.mocked(createPayoutTransfer).mockImplementation((async (_cents: number, destination: string, _meta: unknown, key: string) => {
      const first = paid.get(key);
      if (first && first !== destination) {
        throw Object.assign(new Error('Keys for idempotent requests can only be used with the same parameters'), { type: 'StripeIdempotencyError' });
      }
      paid.set(key, destination);
      return { id: `tr_${destination}` };
    }) as any);
    vi.mocked(prisma.partner.findUnique).mockImplementation((async ({ where }: any) => ({
      stripeConnectId: where.id === UUIDS.partner ? 'acct_a' : 'acct_b',
      stripeConnectStatus: 'active', name: 'Partner', partnerType: 'referral',
    })) as any);
    const pay = (partnerId: string) => payoutPost(new NextRequest('http://localhost:3000/api/partner/payout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ partnerId, placementId: UUIDS.placement }),
    }));

    // Neither request can see the other yet: no ledger rows, no transfer in Stripe's list.
    const responses = await Promise.all([pay(UUIDS.partner), pay(UUIDS.partner2)]);

    expect(responses.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(paid.size).toBe(1);
    expect(eventNames().filter((name) => name === 'partner_payout_sent')).toHaveLength(1);
  });

  it.each([
    { type: 'StripeIdempotencyError' },
    { type: 'StripeAPIError', code: 'idempotency_key_in_use' },
  ])('answers a key conflict (%o) with 409 and records no payout', async (shape) => {
    vi.mocked(createPayoutTransfer).mockRejectedValue(Object.assign(new Error('conflict'), shape));
    const res = await payoutPost(makeRequest());
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/just sent or is in progress/);
    expect(eventNames()).toEqual(['partner_payout_initiated']);
  });

  it('still returns 409 when the reconciliation backfill fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(findExistingPayoutTransfer).mockResolvedValue({ id: 'tr_old' } as any);
    vi.mocked(prisma.memberEvent.create).mockRejectedValue(new Error('db down'));
    const res = await payoutPost(makeRequest());
    expect(res.status).toBe(409);
    expect(createPayoutTransfer).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('returns 500 without paying when Stripe reconciliation itself fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(findExistingPayoutTransfer).mockRejectedValue(new Error('stripe down'));
    const res = await payoutPost(makeRequest());
    expect(res.status).toBe(500);
    expect(createPayoutTransfer).not.toHaveBeenCalled();
    expect(prisma.memberEvent.create).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('returns 409 while a payout initiated under 2 minutes ago may be in flight', async () => {
    withEvents([{ id: 'ev-init', eventName: 'partner_payout_initiated', createdAt: new Date(Date.now() - 30_000) }]);
    const res = await payoutPost(makeRequest());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Payout already in progress for this placement. Please retry shortly.' });
    expect(createPayoutTransfer).not.toHaveBeenCalled();
    expect(prisma.memberEvent.create).not.toHaveBeenCalled();
  });

  it('pays after a stale initiated row when Stripe shows no transfer', async () => {
    withEvents([{ id: 'ev-init', eventName: 'partner_payout_initiated', createdAt: new Date(Date.now() - 3 * 60_000) }]);
    const res = await payoutPost(makeRequest());
    expect(res.status).toBe(200);
    expect(createPayoutTransfer).toHaveBeenCalledTimes(1);
  });

  it('keeps rejecting a placement with a recorded sent event (either spelling)', async () => {
    withEvents([
      { id: 'ev-init', eventName: 'partner_payout_initiated', createdAt: new Date() },
      { id: 'ev-sent', eventName: 'PARTNER_PAYOUT_SENT', createdAt: new Date() },
    ]);
    const res = await payoutPost(makeRequest());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Placement has already been paid out' });
    expect(findExistingPayoutTransfer).not.toHaveBeenCalled();
    expect(createPayoutTransfer).not.toHaveBeenCalled();
  });
});


// ─────────────────────────────────────────────
// POST /api/partner/connect
// ─────────────────────────────────────────────
describe('POST /api/partner/connect', () => {
  const makeRequest = () =>
    new NextRequest('http://localhost:3000/api/partner/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 when user is not authenticated', async () => {
    vi.mocked(getUser).mockResolvedValue(null as any);

    const res = await connectPost(makeRequest());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('returns 403 when user is not a partner', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.user, email: 'user@example.com' } as any);
    vi.mocked(getPartnerForUser).mockResolvedValue(null);

    const res = await connectPost(makeRequest());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden: partner access required' });
  });

  it('returns 404 when partner record is not found', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.user, email: 'user@example.com' } as any);
    vi.mocked(getPartnerForUser).mockResolvedValue({ partnerId: UUIDS.partner, partner: { name: 'Test' }, hasDirectPartnerLink: true } as any);
    vi.mocked(prisma.partner.findUnique).mockResolvedValue(null);

    const res = await connectPost(makeRequest());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Partner not found' });
  });

  it('creates a new Connect account and returns onboarding URL when no account exists', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.user, email: 'user@example.com' } as any);
    vi.mocked(getPartnerForUser).mockResolvedValue({ partnerId: UUIDS.partner, partner: { name: 'Test' }, hasDirectPartnerLink: true } as any);
    vi.mocked(prisma.partner.findUnique).mockResolvedValue({
      id: UUIDS.partner,
      organizationId: UUIDS.org,
      stripeConnectId: null,
      contactEmail: 'partner@example.com',
    } as any);
    vi.mocked(createConnectAccount).mockResolvedValue({ id: 'acct_new123' } as any);
    vi.mocked(createAccountLink).mockResolvedValue({ url: 'https://connect.stripe.com/onboarding/acct_new123' } as any);

    const res = await connectPost(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).toBe('https://connect.stripe.com/onboarding/acct_new123');

    expect(createConnectAccount).toHaveBeenCalledWith(UUIDS.partner, 'partner@example.com');
    expect(createAccountLink).toHaveBeenCalledWith(
      'acct_new123',
      expect.stringContaining('/partner?connect=refresh'),
      expect.stringContaining('/partner?connect=success')
    );
  });

  it('reuses existing Connect account and returns onboarding URL', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.user, email: 'user@example.com' } as any);
    vi.mocked(getPartnerForUser).mockResolvedValue({ partnerId: UUIDS.partner, partner: { name: 'Test' }, hasDirectPartnerLink: true } as any);
    vi.mocked(prisma.partner.findUnique).mockResolvedValue({
      id: UUIDS.partner,
      organizationId: UUIDS.org,
      stripeConnectId: 'acct_existing',
      contactEmail: 'partner@example.com',
    } as any);
    vi.mocked(createAccountLink).mockResolvedValue({ url: 'https://connect.stripe.com/onboarding/acct_existing' } as any);

    const res = await connectPost(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).toBe('https://connect.stripe.com/onboarding/acct_existing');

    expect(createConnectAccount).not.toHaveBeenCalled();
    expect(createAccountLink).toHaveBeenCalledWith(
      'acct_existing',
      expect.stringContaining('/partner?connect=refresh'),
      expect.stringContaining('/partner?connect=success')
    );
  });

  it('falls back to user email when partner has no contact email', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.user, email: 'user@example.com' } as any);
    vi.mocked(getPartnerForUser).mockResolvedValue({ partnerId: UUIDS.partner, partner: { name: 'Test' }, hasDirectPartnerLink: true } as any);
    vi.mocked(prisma.partner.findUnique).mockResolvedValue({
      id: UUIDS.partner,
      organizationId: UUIDS.org,
      stripeConnectId: null,
      contactEmail: null,
    } as any);
    vi.mocked(createConnectAccount).mockResolvedValue({ id: 'acct_new456' } as any);
    vi.mocked(createAccountLink).mockResolvedValue({ url: 'https://connect.stripe.com/onboarding/acct_new456' } as any);

    const res = await connectPost(makeRequest());
    expect(res.status).toBe(200);

    expect(createConnectAccount).toHaveBeenCalledWith(UUIDS.partner, 'user@example.com');
  });

  it('returns 500 on unexpected error during onboarding', async () => {
    vi.mocked(getUser).mockResolvedValue({ id: UUIDS.user, email: 'user@example.com' } as any);
    vi.mocked(getPartnerForUser).mockResolvedValue({ partnerId: UUIDS.partner, partner: { name: 'Test' }, hasDirectPartnerLink: true } as any);
    vi.mocked(prisma.partner.findUnique).mockRejectedValue(new Error('DB failure'));

    const res = await connectPost(makeRequest());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
