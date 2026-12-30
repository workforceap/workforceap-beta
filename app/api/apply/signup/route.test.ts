vi.mock('@/lib/tenant/withTenantScope', () => ({ crossTenantOK: (fn: () => Promise<unknown>) => fn() }));
// @vitest-environment node
/**
 * Colocated route test for POST /api/apply/signup.
 *
 * Focus: the zod schema's ageGroup enum (Concordia HS launch adds 'under_18')
 * and that an accepted ageGroup lands in the created application's notes;
 * plus partner-sponsored enrollment stamping (Phase B2) — funding provenance
 * on CourseEnrollment, the soft seat cap, cookie-only partner refs, and the
 * school fields written for high-school partners.
 * All heavy dependencies (Supabase, Prisma, Resend email, rate limiting)
 * are mocked so the test exercises validation + the handler's data mapping.
 *
 * NOTE: collected by the default `pnpm test` run — this file is explicitly
 * included in vitest.config.ts alongside the tests/, lib/, components/ globs.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { PARTNER_REF_COOKIE } from '@/lib/apply/applyReferralCapture';

vi.mock('next/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/server')>();
  return {
    ...actual,
    // Match production: schedule side effects after the response. In tests,
    // run on the next microtask so awaits that flush the queue still see emails.
    after: (fn: () => unknown) => {
      void Promise.resolve().then(fn);
    },
  };
});

type PartnerRow = {
  id: string;
  name: string;
  partnerType: string;
  contactEmail: string | null;
  notifyOnEnrollment: boolean;
  sponsoredEnrollment: boolean;
  sponsorshipFundingSource: string | null;
  sponsorshipTermLabel: string | null;
  sponsorshipStartsAt: Date | null;
  sponsorshipEndsAt: Date | null;
  sponsorshipSeatCap: number | null;
  schoolDistrict: string | null;
};

type UpsertArgs = { create: Record<string, unknown>; update: Record<string, unknown> };

const state = vi.hoisted(() => ({
  applicationCreates: [] as { data: { notes?: string | null } }[],
  /** Row returned by `partner.findFirst`; null means "no such partner". */
  partner: null as Record<string, unknown> | null,
  partnerLookups: [] as { where: { OR?: { referralCode?: string; slug?: string }[] } }[],
  /** Value `courseEnrollment.count` reports for already-sponsored seats. */
  sponsoredSeatCount: 0,
  enrollmentUpserts: [] as UpsertArgs[],
  enrollmentUpdateManys: [] as {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }[],
  /** `where` args passed to `courseEnrollment.count` (seat-cap denominator). */
  enrollmentCounts: [] as Record<string, unknown>[],
  profileUpserts: [] as UpsertArgs[],
  /** Row `profile.upsert` returns (the saved minor facts); a returning applicant's existing flags. */
  savedProfile: { isMinor: false, dob: null } as { isMinor: boolean; dob: Date | null },
  /** Request cookies visible to the route via `next/headers`. */
  cookies: {} as Record<string, string>,
  /** Cookies the route wrote back via `cookieStore.set`. */
  cookieSets: [] as { name: string; value: string; options: Record<string, unknown> }[],
  /** Args passed to `partnerReferral.upsert`. */
  partnerReferralUpserts: [] as {
    where: Record<string, unknown>;
    create: Record<string, unknown>;
    update: Record<string, unknown>;
  }[],
  /** Args passed to the admin new-application alert email. */
  adminEmails: [] as { applicationNotes?: string }[],

  existingAccount: null as { id: string; email?: string } | null,
  /** Raw ILIKE candidate rows, for exercising wildcard-pattern matches verbatim. */
  emailCandidates: null as { id: string; email: string }[] | null,
  emailLookups: [] as unknown[],
  resolvedOrgId: 'org-test-1',
  provisionCalls: [] as Array<{ headers?: unknown; programSlug?: string | null }>,
  userUpserts: [] as Array<{ create: Record<string, unknown>; update: Record<string, unknown> }>,
  screeningUpserts: [] as UpsertArgs[],
  savedScreening: null as Record<string, unknown> | null,
  screeningLocks: [] as unknown[],
  reviewResets: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>,
  userUpsertError: null as unknown,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkApplySignupRateLimit: vi.fn(async () => ({ success: true })),
  checkSignupEmailRateLimit: vi.fn(async () => ({ success: true })),
}));

vi.mock('@/lib/turnstile/verifyTurnstile', () => ({
  verifyTurnstileResponse: vi.fn(async () => true),
}));

vi.mock('@/lib/db/prisma', () => {
  const tx = {
    $queryRaw: vi.fn(async (query: { values: unknown[] }) => {
      // Partner seat lock binds one id; screening evidence locks bind more.
      if (!query?.values || query.values.length !== 1) {
        state.screeningLocks.push(query);
      }
      return [{ id: query?.values?.[0] }];
    }),
    user: {
      updateMany: vi.fn(async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        state.reviewResets.push(args);
        return { count: 1 };
      }),
      upsert: vi.fn(async (args: { create: Record<string, unknown>; update: Record<string, unknown> }) => {
        state.userUpserts.push(args);
        if (state.userUpsertError) throw state.userUpsertError;
        return {};
      }),
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async (args: unknown) => { state.emailLookups.push(args); return state.existingAccount; }),
      // The route uses findMany + an exact-email filter because
      // `mode: 'insensitive'` is ILIKE and the caller's address is the pattern.
      // Echo the queried address onto the row so an "existing account" fixture
      // still represents a genuine exact match.
      findMany: vi.fn(async (args: { where?: { email?: { equals?: string } } }) => {
        state.emailLookups.push(args);
        if (state.emailCandidates) return state.emailCandidates;
        if (!state.existingAccount) return [];
        return [{ email: args?.where?.email?.equals, ...state.existingAccount }];
      }),
    },
    courseEnrollment: {
      findMany: vi.fn(async () => []),
      upsert: vi.fn(async (args: { create: Record<string, unknown>; update: Record<string, unknown> }) => {
        state.enrollmentUpserts.push(args);
        return {};
      }),
      count: vi.fn(async (args: { where: Record<string, unknown> }) => {
        state.enrollmentCounts.push(args.where);
        return state.sponsoredSeatCount;
      }),
      updateMany: vi.fn(
        async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          state.enrollmentUpdateManys.push(args);
          return { count: 1 };
        }
      ),
    },
    profile: {
      upsert: vi.fn(async (args: { create: Record<string, unknown>; update: Record<string, unknown> }) => {
        state.profileUpserts.push(args);
        const created = args.create as { isMinor?: boolean };
        return {
          isMinor: state.savedProfile.isMinor || created.isMinor === true,
          dob: state.savedProfile.dob,
        };
      }),
    },
    application: {
      create: vi.fn(async (args: { data: { notes?: string | null } }) => {
        state.applicationCreates.push(args);
        return { id: 'app-test-1' };
      }),
    },
    applyEligibilityScreening: {
      findUnique: vi.fn(async () => state.savedScreening),
      upsert: vi.fn(async (args: {
        where: Record<string, unknown>;
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }) => {
        state.screeningUpserts.push(args);
        state.savedScreening = { ...args.create };
        return {};
      }),
    },
    partnerReferral: {
      // A bare `create` against `@@unique([partnerId, memberId])` throws
      // P2002 the second time a returning applicant re-submits — which the
      // durable ref cookie makes routine — rolling the whole transaction back
      // into a generic 500. Throwing here makes any regression to `create`
      // fail loudly instead of only under a real database.
      create: vi.fn(async () => {
        throw new Error(
          'partnerReferral.create must not be used: a re-submit would violate ' +
            '@@unique([partnerId, memberId]) and 500 the whole signup'
        );
      }),
      upsert: vi.fn(
        async (args: {
          where: Record<string, unknown>;
          create: Record<string, unknown>;
          update: Record<string, unknown>;
        }) => {
          state.partnerReferralUpserts.push(args);
          return {};
        }
      ),
    },
    partner: {
      findFirst: vi.fn(async (args: { where: { OR?: { referralCode?: string; slug?: string }[] } }) => {
        state.partnerLookups.push(args);
        return state.partner;
      }),
    },
  };
  return {
    prisma: {
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    },
  };
});

vi.mock('@/lib/content/programs', () => ({
  getProgramBySlug: vi.fn((slug: string) =>
    slug === 'it-support-professional-certificate-ibm'
      ? { slug, title: 'IT Support Professional Certificate (IBM)' }
      : null
  ),
}));

vi.mock('@prisma/client', async (original) => ({
  ...await original<typeof import('@prisma/client')>(),
  ApplicationStatus: { PENDING: 'PENDING' },
}));

vi.mock('@/lib/events/track', () => ({
  trackEvent: vi.fn(async () => undefined),
}));

vi.mock('@/lib/analytics/conversionValue', () => ({
  getConversionValuePayload: vi.fn(() => ({})),
}));

vi.mock('@/lib/tenant/organization', () => ({
  getDefaultOrganizationId: vi.fn(async () => 'org-test-1'),
}));

vi.mock('@/lib/tenant/resolveProvisionOrg', () => ({

  resolveProvisionOrganizationId: vi.fn(async () => 'org-test-1'),
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: vi.fn(),
}));

vi.mock('@/lib/observability/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
  withSystemGuc: (fn: () => Promise<unknown>) => fn(),
}));

vi.mock('@/lib/db/withDbRetry', () => ({
  withDbRetry: vi.fn(async (fn: () => unknown) => fn()),
  isConnectionAcquisitionError: vi.fn(() => false),
}));

vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: vi.fn(() => { throw new Error('Unexpected admin Auth access from apply signup'); }),
}));

vi.mock('@/lib/email', () => ({
  sendApplicationConfirmationEmail: vi.fn(async () => undefined),
  sendNewApplicationAdminEmail: vi.fn(async (args: { applicationNotes?: string }) => {
    state.adminEmails.push(args);
    return undefined;
  }),
  sendSchoolEnrollmentParentAckEmail: vi.fn(async () => undefined),
  sendSchoolEnrollmentPartnerAckEmail: vi.fn(async () => undefined),
}));

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    getAll: () => Object.entries(state.cookies).map(([name, value]) => ({ name, value })),
    get: (name: string) =>
      name in state.cookies ? { name, value: state.cookies[name] } : undefined,
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      state.cookieSets.push({ name, value, options });
    },
  })),
}));

vi.mock('@/lib/supabaseCookieOptions', () => ({
  mergeSupabaseAuthCookieWrite: (_value: string, options?: Record<string, unknown>) => options ?? {},
  getSupabaseCookieOptions: vi.fn(() => ({})),
}));

const supabaseGetUser = vi.fn(async () => ({ data: { user: null }, error: null }));
const supabaseSignUp = vi.fn(async () => ({
  data: {
    user: {
      id: 'user-test-1',
      email: 'applicant@example.com',
      identities: [{ id: 'identity-test-1', user_id: 'user-test-1' }],
    },
    session: null,
  },
  error: null,
}));

vi.mock('@supabase/ssr', () => ({
  createServerClient: vi.fn(() => ({
    auth: {
      // The route refuses to overwrite an existing browser session (9/2/26).
      getUser: supabaseGetUser,
      signUp: supabaseSignUp,
    },
  })),
}));

import { POST } from './route';
import {
  sendApplicationConfirmationEmail,
  sendNewApplicationAdminEmail,
  sendSchoolEnrollmentParentAckEmail,
  sendSchoolEnrollmentPartnerAckEmail,
} from '@/lib/email';
import { captureApiError } from '@/lib/observability/captureApiError';
import { logger } from '@/lib/observability/logger';
import { getSupabaseAdmin } from '@/lib/supabase-admin';
import { trackEvent } from '@/lib/events/track';

function makeRequest(overrides: Record<string, unknown> = {}) {
  const body = {
    firstName: 'Concordia',
    lastName: 'Student',
    email: 'applicant@example.com',
    phone: '5125550199',
    password: 'Password123!',
    programRankedSlugs: ['it-support-professional-certificate-ibm'],
    city: 'Austin',
    state: 'TX',
    zip: '78701',
    county: 'Travis',
    eligibilityQ1: 'yes',
    eligibilityQ2: 'yes',
    eligibilityQualifies: true,
    eligibilityYesCount: 2,
    ...overrides,
  };
  return new NextRequest('http://localhost:3000/api/apply/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function resetState() {
  state.existingAccount = null;
  state.emailCandidates = null;
  state.emailLookups.length = 0;
  state.applicationCreates.length = 0;
  state.partnerLookups.length = 0;
  state.enrollmentUpserts.length = 0;
  state.enrollmentUpdateManys.length = 0;
  state.enrollmentCounts.length = 0;
  state.profileUpserts.length = 0;
  state.savedProfile = { isMinor: false, dob: null };
  state.cookieSets.length = 0;
  state.partnerReferralUpserts.length = 0;
  state.adminEmails.length = 0;
  state.screeningUpserts.length = 0;
  state.savedScreening = null;
  state.screeningLocks.length = 0;
  state.reviewResets.length = 0;
  state.userUpsertError = null;

  state.provisionCalls.length = 0;
  state.userUpserts.length = 0;
  state.resolvedOrgId = 'org-test-1';
  state.partner = null;
  state.sponsoredSeatCount = 0;
  state.cookies = {};
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-key';
  delete process.env.NEXT_PUBLIC_CAPTCHA_ENABLED;
  vi.clearAllMocks();
}

describe('POST /api/apply/signup ageGroup validation', () => {
  beforeEach(resetState);

  it('accepts ageGroup "under_18" and records it in application notes', async () => {
    const res = await POST(makeRequest({ ageGroup: 'under_18' }));
    expect(res.status).toBe(200);
    const json = (await res.json()) as { success?: boolean };
    expect(json.success).toBe(true);

    expect(state.applicationCreates).toHaveLength(1);
    expect(state.applicationCreates[0].data.notes).toContain('Age group: under_18');
  });

  it('still accepts the existing ageGroup values', async () => {
    for (const ageGroup of ['18_24', '25_50', '50_plus']) {
      state.applicationCreates.length = 0;
      const res = await POST(makeRequest({ ageGroup }));
      expect(res.status).toBe(200);
      expect(state.applicationCreates[0].data.notes).toContain(`Age group: ${ageGroup}`);
    }
  });

  it('rejects an invalid ageGroup like "under_13" with a 400', async () => {
    const res = await POST(makeRequest({ ageGroup: 'under_13' }));
    expect(res.status).toBe(400);
    expect(state.applicationCreates).toHaveLength(0);
  });

  // WAP-242 item 3: a validation failure names its field by code, so the form
  // can localise it without reading the English message.
  it('reports a validation failure as invalid_field with the field name', async () => {
    const res = await POST(makeRequest({ email: 'not-an-email' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: 'invalid_field', field: 'email' });
  });

  // Staff were receiving mistyped contact details; reject them server-side too.
  it.each([
    ['too few digits', '512555010'],
    ['too many digits', '51255501001'],
    ['area code starting with 0', '0125550100'],
    ['one repeated digit', '5555555555'],
  ])('rejects a phone number with %s', async (_label, phone) => {
    const res = await POST(makeRequest({ phone }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: 'invalid_field', field: 'phone' });
    expect(state.applicationCreates).toHaveLength(0);
  });

  it('accepts a phone typed with the +1 country code', async () => {
    const res = await POST(makeRequest({ phone: '+1 (512) 555-0100' }));
    expect(res.status).toBe(200);
  });

  it.each(['mike@gmial.com', 'mike@gmail.con', 'mike@gmail'])('rejects the mistyped email %s', async (email) => {
    const res = await POST(makeRequest({ email }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: 'invalid_field', field: 'email' });
    expect(state.applicationCreates).toHaveLength(0);
  });

  it('accepts a missing ageGroup (optional field)', async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(state.applicationCreates[0].data.notes ?? '').not.toContain('Age group:');
  });

  it.each(['512555010', '0125550100', '5555555555'])(
    'rejects a parent/guardian phone that would not be a real US number (%s)',
    async (parentGuardianPhone) => {
      const res = await POST(makeRequest({ ageGroup: 'under_18', parentGuardianPhone }));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ reason: 'invalid_field', field: 'parentGuardianPhone' });
      expect(state.profileUpserts).toHaveLength(0);
    },
  );

  it('accepts an optional parent/guardian phone with a leading +1 and stores it', async () => {
    const res = await POST(makeRequest({
      ageGroup: 'under_18',
      parentGuardianName: 'Alex Rader',
      parentGuardianPhone: '+1 (512) 555-0142',
    }));
    expect(res.status).toBe(200);
    expect(state.profileUpserts[0].create).toMatchObject({
      parentGuardianName: 'Alex Rader',
      parentGuardianPhone: '+1 (512) 555-0142',
    });
  });

  it('allows an omitted parent/guardian phone', async () => {
    const res = await POST(makeRequest({ ageGroup: 'under_18', parentGuardianPhone: '' }));
    expect(res.status).toBe(200);
  });
});

/**
 * Phase B2: a partner with an active sponsorship stamps funding provenance
 * onto the enrollment it creates. Every assertion here also pins the negative
 * case — no ref, an inactive window, or a full seat cap must leave the
 * enrollment payload exactly as it was before this feature.
 */
describe('POST /api/apply/signup sponsored enrollment', () => {
  beforeEach(resetState);

  function sponsoringPartner(overrides: Partial<PartnerRow> = {}): PartnerRow {
    return {
      id: 'partner-concordia',
      name: 'Concordia High School',
      partnerType: 'community',
      contactEmail: 'marianne.rader@chsaustin.org',
      notifyOnEnrollment: true,
      sponsoredEnrollment: true,
      sponsorshipFundingSource: null,
      sponsorshipTermLabel: 'Fall 2026',
      sponsorshipStartsAt: null,
      sponsorshipEndsAt: null,
      sponsorshipSeatCap: null,
      schoolDistrict: null,
      ...overrides,
    };
  }

  function enrollmentCreate(): Record<string, unknown> {
    expect(state.enrollmentUpserts).toHaveLength(1);
    return state.enrollmentUpserts[0].create;
  }

  it('stamps funding source, notes, and sponsoring partner on the enrollment', async () => {
    state.partner = sponsoringPartner();

    const res = await POST(makeRequest({ referralRef: 'concordia-hs' }));
    expect(res.status).toBe(200);

    expect(enrollmentCreate()).toMatchObject({
      fundingSource: 'PARTNER_ORG',
      fundingNotes: 'Sponsored by Concordia High School (Fall 2026)',
      sponsoredByPartnerId: 'partner-concordia',
    });
  });

  it('never clobbers an admin-set funding source on an existing enrollment', async () => {
    state.partner = sponsoringPartner();

    await POST(makeRequest({ referralRef: 'concordia-hs' }));

    // The update branch deliberately omits fundingSource/fundingNotes; the
    // stamp lands via a null-scoped updateMany instead.
    expect(state.enrollmentUpserts[0].update).not.toHaveProperty('fundingSource');
    expect(state.enrollmentUpdateManys).toHaveLength(1);
    expect(state.enrollmentUpdateManys[0].where).toMatchObject({ fundingSource: null });
    expect(state.enrollmentUpdateManys[0].data).toMatchObject({
      fundingSource: 'PARTNER_ORG',
      fundingNotes: 'Sponsored by Concordia High School (Fall 2026)',
    });
  });

  it('moves all three provenance fields together, never the sponsor id alone', async () => {
    // A returning applicant whose enrollment already has funding must keep
    // school A's fundingNotes AND school A's sponsor id. Stamping
    // sponsoredByPartnerId on the upsert's update branch (as this used to)
    // was unguarded: it produced mismatched provenance, and because the
    // seat-cap denominator counts sponsoredByPartnerId, a self-funded student
    // silently consumed a school's seat.
    state.partner = sponsoringPartner();

    await POST(makeRequest({ referralRef: 'concordia-hs' }));

    expect(state.enrollmentUpserts[0].update).not.toHaveProperty('sponsoredByPartnerId');
    expect(state.enrollmentUpserts[0].update).not.toHaveProperty('fundingNotes');
    // All three ride the same fundingSource-null-guarded write.
    expect(state.enrollmentUpdateManys[0].data).toEqual({
      fundingSource: 'PARTNER_ORG',
      fundingNotes: 'Sponsored by Concordia High School (Fall 2026)',
      sponsoredByPartnerId: 'partner-concordia',
    });
  });

  it('also guards the stamp on fundingNotes being empty', async () => {
    // Admins can record fundingNotes with a null fundingSource via
    // /api/admin/members/[id]/enrollment-funding; those notes are a
    // deliberate human record and must not be overwritten.
    state.partner = sponsoringPartner();

    await POST(makeRequest({ referralRef: 'concordia-hs' }));

    expect(state.enrollmentUpdateManys[0].where).toMatchObject({
      fundingSource: null,
      fundingNotes: null,
    });
  });

  it('honors the partner\'s explicit funding source', async () => {
    state.partner = sponsoringPartner({ sponsorshipFundingSource: 'GRANT' });

    await POST(makeRequest({ referralRef: 'concordia-hs' }));

    expect(enrollmentCreate()).toMatchObject({ fundingSource: 'GRANT' });
  });

  it('does not stamp when the sponsorship window has expired', async () => {
    state.partner = sponsoringPartner({
      sponsorshipStartsAt: new Date('2020-01-01T00:00:00Z'),
      sponsorshipEndsAt: new Date('2020-12-31T00:00:00Z'),
    });

    const res = await POST(makeRequest({ referralRef: 'concordia-hs' }));
    expect(res.status).toBe(200);

    const create = enrollmentCreate();
    expect(create).not.toHaveProperty('fundingSource');
    expect(create).not.toHaveProperty('fundingNotes');
    expect(create).not.toHaveProperty('sponsoredByPartnerId');
    expect(state.enrollmentUpdateManys).toHaveLength(0);
  });

  it('does not stamp for a partner that does not sponsor enrollment', async () => {
    state.partner = sponsoringPartner({ sponsoredEnrollment: false });

    const res = await POST(makeRequest({ referralRef: 'some-partner' }));
    expect(res.status).toBe(200);

    expect(enrollmentCreate()).not.toHaveProperty('sponsoredByPartnerId');
  });

  it('leaves the enrollment unstamped but the student enrolled when the seat cap is reached', async () => {
    state.partner = sponsoringPartner({ sponsorshipSeatCap: 25 });
    state.sponsoredSeatCount = 25;

    const res = await POST(makeRequest({ referralRef: 'concordia-hs' }));
    // Soft cap: a full cap must never error a student out of the funnel.
    expect(res.status).toBe(200);

    const create = enrollmentCreate();
    expect(create).not.toHaveProperty('fundingSource');
    expect(create).not.toHaveProperty('sponsoredByPartnerId');
    expect(state.enrollmentUpdateManys).toHaveLength(0);
  });

  it('keeps the seat-cap note out of Application.notes and in the admin alert', async () => {
    // PRIVACY: Application.notes is returned verbatim to the member by the
    // self-serve GDPR export (lib/member/exportData.ts). "Your school ran out
    // of funded seats, funding pending admin review" is a staff signal, not
    // something to hand a student.
    state.partner = sponsoringPartner({ sponsorshipSeatCap: 25 });
    state.sponsoredSeatCount = 25;

    await POST(makeRequest({ referralRef: 'concordia-hs', ageGroup: 'under_18' }));

    const notes = state.applicationCreates[0].data.notes ?? '';
    expect(notes).not.toContain('Seat cap');
    expect(notes).not.toContain('funding pending admin review');
    // The rest of the notes are unaffected.
    expect(notes).toContain('Age group: under_18');

    // Staff still get the signal, on the admin alert email.
    expect(state.adminEmails).toHaveLength(1);
    expect(state.adminEmails[0].applicationNotes).toContain(
      'Seat cap reached for Concordia High School sponsorship — funding pending admin review'
    );
    expect(state.adminEmails[0].applicationNotes).toContain('Age group: under_18');
  });

  it('does not add a seat-cap line to the admin alert when seats remain', async () => {
    state.partner = sponsoringPartner({ sponsorshipSeatCap: 25 });
    state.sponsoredSeatCount = 24;

    await POST(makeRequest({ referralRef: 'concordia-hs' }));

    expect(state.adminEmails[0].applicationNotes ?? '').not.toContain('Seat cap');
  });

  it('counts seats only inside the sponsorship window', async () => {
    // Nothing ever clears sponsoredByPartnerId, so an unscoped count keeps
    // reading last term's total after a rollover — at which point every new
    // student silently lands unfunded.
    // A window around "now" so the sponsorship is active without mocking the
    // clock; the assertion is on the filter, which is the actual mechanism.
    const startsAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const endsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    state.partner = sponsoringPartner({
      sponsorshipSeatCap: 25,
      sponsorshipStartsAt: startsAt,
      sponsorshipEndsAt: endsAt,
    });
    // Prior-term enrollments are excluded by the filter, so the count the
    // route sees is this term's only.
    state.sponsoredSeatCount = 3;

    await POST(makeRequest({ referralRef: 'concordia-hs' }));

    expect(state.enrollmentCounts).toHaveLength(1);
    expect(state.enrollmentCounts[0]).toEqual({
      sponsoredByPartnerId: 'partner-concordia',
      enrolledAt: { gte: startsAt, lte: endsAt },
    });
    // Under this term's cap, so it still stamps.
    expect(enrollmentCreate()).toMatchObject({ sponsoredByPartnerId: 'partner-concordia' });
  });

  it('counts every sponsored seat when the partner has no window configured', async () => {
    state.partner = sponsoringPartner({ sponsorshipSeatCap: 25 });

    await POST(makeRequest({ referralRef: 'concordia-hs' }));

    expect(state.enrollmentCounts[0]).toEqual({
      sponsoredByPartnerId: 'partner-concordia',
    });
  });

  it('still stamps while seats remain under the cap', async () => {
    state.partner = sponsoringPartner({ sponsorshipSeatCap: 25 });
    state.sponsoredSeatCount = 24;

    await POST(makeRequest({ referralRef: 'concordia-hs' }));

    expect(enrollmentCreate()).toMatchObject({ sponsoredByPartnerId: 'partner-concordia' });
    expect(state.applicationCreates[0].data.notes ?? '').not.toContain('Seat cap reached');
  });

  it('resolves the partner from the ref cookie when the body carries none', async () => {
    state.partner = sponsoringPartner();
    state.cookies[PARTNER_REF_COOKIE] = 'concordia-hs';

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);

    expect(state.partnerLookups).toHaveLength(1);
    expect(state.partnerLookups[0].where.OR).toEqual([
      { referralCode: 'concordia-hs' },
      { slug: 'concordia-hs' },
    ]);
    expect(enrollmentCreate()).toMatchObject({ sponsoredByPartnerId: 'partner-concordia' });
  });

  it('prefers the body ref over the cookie', async () => {
    state.partner = sponsoringPartner();
    state.cookies[PARTNER_REF_COOKIE] = 'stale-partner';

    await POST(makeRequest({ referralRef: 'Concordia-HS' }));

    expect(state.partnerLookups[0].where.OR).toEqual([
      { referralCode: 'concordia-hs' },
      { slug: 'concordia-hs' },
    ]);
  });

  it('looks up no partner at all when neither body nor cookie has a ref', async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(state.partnerLookups).toHaveLength(0);
    expect(enrollmentCreate()).not.toHaveProperty('sponsoredByPartnerId');
  });

  it('records school name and district on the profile for a high_school partner', async () => {
    state.partner = sponsoringPartner({
      partnerType: 'high_school',
      schoolDistrict: 'Austin ISD',
    });

    const res = await POST(makeRequest({ referralRef: 'concordia-hs' }));
    expect(res.status).toBe(200);

    expect(state.profileUpserts).toHaveLength(1);
    expect(state.profileUpserts[0].create).toMatchObject({
      schoolName: 'Concordia High School',
      schoolDistrict: 'Austin ISD',
    });
    expect(state.profileUpserts[0].update).toMatchObject({
      schoolName: 'Concordia High School',
      schoolDistrict: 'Austin ISD',
    });
  });

  it('does not treat high-school applicants as employed job-seekers', async () => {
    state.partner = sponsoringPartner({
      partnerType: 'high_school',
      schoolDistrict: 'Austin ISD',
    });

    const res = await POST(
      makeRequest({
        referralRef: 'concordia-hs',
        ageGroup: 'under_18',
        gradeLevel: '11',
        schoolName: 'Concordia High School',
        parentGuardianName: 'Alex Rader',
        parentGuardianEmail: 'parent@example.com',
        eligibilityQ1: null,
        eligibilityQ2: null,
        county: null,
        primaryBarriers: ['high_school_student'],
      }),
    );
    expect(res.status).toBe(200);

    expect(state.profileUpserts[0].create).toMatchObject({
      hasEmploymentBarrier: false,
      barrierTypes: ['high_school_student'],
      gradeLevel: '11',
      parentGuardianName: 'Alex Rader',
    });
    const notes = state.applicationCreates[0].data.notes ?? '';
    expect(notes).toContain('high-school student');
    expect(notes).toContain('Age group: under_18');
    expect(notes).toContain('Grade: 11');
    expect(notes).not.toContain('Quick eligibility');
    expect(notes).not.toContain('County:');
  });

  it('leaves the profile school fields untouched for a non-school partner', async () => {
    state.partner = sponsoringPartner({ partnerType: 'community' });

    await POST(makeRequest({ referralRef: 'concordia-hs' }));

    expect(state.profileUpserts[0].create).not.toHaveProperty('schoolName');
    expect(state.profileUpserts[0].update).not.toHaveProperty('schoolDistrict');
  });

  it('omits schoolDistrict entirely when the partner has none', async () => {
    // The key used to be written unconditionally, so a partner with a null
    // district nulled out a district an admin had already recorded.
    state.partner = sponsoringPartner({ partnerType: 'high_school', schoolDistrict: null });

    await POST(makeRequest({ referralRef: 'concordia-hs' }));

    expect(state.profileUpserts[0].create).toMatchObject({ schoolName: 'Concordia High School' });
    expect(state.profileUpserts[0].create).not.toHaveProperty('schoolDistrict');
    expect(state.profileUpserts[0].update).not.toHaveProperty('schoolDistrict');
  });

  it('omits schoolDistrict when the partner has only whitespace', async () => {
    state.partner = sponsoringPartner({ partnerType: 'high_school', schoolDistrict: '   ' });

    await POST(makeRequest({ referralRef: 'concordia-hs' }));

    expect(state.profileUpserts[0].update).not.toHaveProperty('schoolDistrict');
  });
});

/**
 * Phase B2 hardening: the durable partner-ref cookie is client-held state on
 * a funnel that runs on school lab and library machines. It has to be
 * re-validated on read, consumed exactly once, and it must never turn a
 * returning applicant's re-submit into a 500.
 */
describe('POST /api/apply/signup partner ref cookie handling', () => {
  beforeEach(resetState);

  function sponsoringPartner(): Record<string, unknown> {
    return {
      id: 'partner-concordia',
      name: 'Concordia High School',
      partnerType: 'high_school',
      contactEmail: 'marianne.rader@chsaustin.org',
      notifyOnEnrollment: true,
      sponsoredEnrollment: true,
      sponsorshipFundingSource: null,
      sponsorshipTermLabel: '2026',
      sponsorshipStartsAt: null,
      sponsorshipEndsAt: null,
      sponsorshipSeatCap: null,
      schoolDistrict: 'Austin ISD',
    };
  }

  function clearedRefCookies() {
    return state.cookieSets.filter((c) => c.name === PARTNER_REF_COOKIE);
  }

  it('expires the ref cookie once it has been consumed', async () => {
    // Shared-device safety: without this, applicants #2..N for the next 30
    // days inherit the first student's school — attribution, funding stamp,
    // and the schoolName/schoolDistrict that drive minor/consent handling.
    state.partner = sponsoringPartner();
    state.cookies[PARTNER_REF_COOKIE] = 'concordia';

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);

    expect(clearedRefCookies()).toHaveLength(1);
    expect(clearedRefCookies()[0]).toMatchObject({
      value: '',
      options: {
        maxAge: 0,
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: false,
      },
    });
  });

  it('expires a malformed ref cookie too', async () => {
    state.cookies[PARTNER_REF_COOKIE] = '../admin';

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);

    // Never looked up, but still cleared so it cannot linger for 30 days.
    expect(state.partnerLookups).toHaveLength(0);
    expect(clearedRefCookies()).toHaveLength(1);
  });

  it('writes no ref cookie at all for a signup that never had one', async () => {
    // The no-partner path must stay byte-identical to pre-Phase-B2 behavior,
    // including emitting no Set-Cookie header.
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(clearedRefCookies()).toHaveLength(0);
  });

  it('re-validates the cookie value instead of trusting it', async () => {
    // The body field is bounded by zod (.max(100)); the cookie path skipped
    // every one of those checks.
    for (const bad of [
      '../admin',
      '%2Fetc%2Fpasswd',
      'a\r\nSet-Cookie: evil=1',
      'partner ref',
      'a'.repeat(65),
      '   ',
    ]) {
      resetState();
      state.partner = sponsoringPartner();
      state.cookies[PARTNER_REF_COOKIE] = bad;

      const res = await POST(makeRequest());
      expect(res.status).toBe(200);
      expect(state.partnerLookups, `cookie value should be rejected: ${bad}`).toHaveLength(0);
      expect(state.enrollmentUpserts[0].create).not.toHaveProperty('sponsoredByPartnerId');
    }
  });

  it('normalizes a valid but uppercase cookie value', async () => {
    state.partner = sponsoringPartner();
    state.cookies[PARTNER_REF_COOKIE] = 'CONCORDIA';

    await POST(makeRequest());

    expect(state.partnerLookups[0].where.OR).toEqual([
      { referralCode: 'concordia' },
      { slug: 'concordia' },
    ]);
  });

  it('upserts the partner referral so a re-submit cannot 500', async () => {
    // The mocked `partnerReferral.create` throws, standing in for the P2002 a
    // returning applicant hits under `@@unique([partnerId, memberId])` — a
    // path the durable cookie makes routine (e.g. someone who applied but
    // never confirmed their email, where Supabase returns the real user).
    state.partner = sponsoringPartner();
    state.cookies[PARTNER_REF_COOKIE] = 'concordia';

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);

    expect(state.partnerReferralUpserts).toHaveLength(1);
    expect(state.partnerReferralUpserts[0]).toEqual({
      where: {
        partnerId_memberId: { partnerId: 'partner-concordia', memberId: 'user-test-1' },
      },
      create: { partnerId: 'partner-concordia', memberId: 'user-test-1' },
      // Empty so a re-submit preserves the original referredAt and any
      // admin-assigned partner user.
      update: {},
    });
  });

  it('records no partner referral when there is no ref at all', async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(state.partnerReferralUpserts).toHaveLength(0);
  });
});

describe('POST /api/apply/signup WS4 eligibility extended fields', () => {
  beforeEach(resetState);

  it('locks saved screening evidence and resets staff review only for new or changed answers', async () => {
    expect((await POST(makeRequest())).status).toBe(200);
    expect(state.screeningLocks[0]).toMatchObject({ values: ['user-test-1', 'org-test-1'] });
    expect(state.reviewResets).toEqual([{
      where: { id: 'user-test-1', organizationId: 'org-test-1', deletedAt: null },
      data: {
        wioaReviewStatus: 'pending', wioaReviewedAt: null,
        wioaReviewedByUserId: null, wioaReviewNotes: null,
      },
    }]);

    state.reviewResets.length = 0;
    expect((await POST(makeRequest())).status).toBe(200);
    expect((await POST(makeRequest({ hearAbout: 'Other', hearAboutOther: 'Neighborhood event', partnerAmbassadorReferral: 'New Ambassador' }))).status).toBe(200);
    expect(state.reviewResets).toEqual([]);

    expect((await POST(makeRequest({ receivingUnemployment: 'yes' }))).status).toBe(200);
    expect(state.reviewResets).toHaveLength(1);
    expect(state.reviewResets[0].data).toHaveProperty('wioaReviewStatus', 'pending');
  });

  it('retains the signup supplied result rather than applying the questionnaire scoring policy', async () => {
    const res = await POST(makeRequest({
      eligibilityQ1: 'yes', eligibilityQ2: 'yes', eligibilityQ3: 'yes',
      eligibilityQualifies: false, eligibilityYesCount: 0,
    }));
    expect(res.status).toBe(200);
    expect(state.screeningUpserts[0].create).toMatchObject({ qualifies: false, yesCount: 0 });
    expect(state.screeningUpserts[0].update).toMatchObject({ qualifies: false, yesCount: 0 });
  });

  it('preserves the existing null result fallback and stores an incomplete triad as given', async () => {
    const res = await POST(makeRequest({
      eligibilityQualifies: null, eligibilityYesCount: null,
      eligibilityQ1: 'yes', eligibilityQ2: 'yes', eligibilityQ3: null,
    }));
    expect(res.status).toBe(200);
    expect(state.screeningUpserts[0].create).toMatchObject({ q3: null, qualifies: false, yesCount: 0 });
    resetState();
    const incomplete = await POST(makeRequest({ eligibilityQ1: null, eligibilityQ2: 'yes' }));
    expect(incomplete.status).toBe(200);
    expect(state.screeningUpserts).toHaveLength(1);
    expect(state.screeningUpserts[0].create).toMatchObject({ q1: null, q2: 'yes' });
  });

  it('persists unemployment / SNAP answers given without the triad, and keeps them out of the notes', async () => {
    // Before WAP-170/172 these answers survived only as lines in
    // Application.notes; the notes now carry a pointer, so the screening row
    // has to be written even when q1/q2 were skipped.
    const res = await POST(
      makeRequest({
        eligibilityQ1: null,
        eligibilityQ2: null,
        eligibilityQ3: null,
        eligibilityQualifies: null,
        eligibilityYesCount: null,
        receivingUnemployment: 'yes',
        exhaustedUnemployment: 'no',
        layoffCompany: 'Acme Logistics',
        snapWic: 'yes',
        publicAssistancePrograms: ['snap'],
        publicAssistanceHelpRequested: 'yes',
      }),
    );
    expect(res.status).toBe(200);
    expect(state.screeningUpserts).toHaveLength(1);
    expect(state.screeningUpserts[0].create).toMatchObject({
      q1: null,
      q2: null,
      q3: null,
      qualifies: false,
      yesCount: 0,
      receivingUnemployment: 'yes',
      exhaustedUnemployment: 'no',
      layoffCompany: 'Acme Logistics',
      snapWic: 'yes',
      publicAssistancePrograms: ['snap'],
      publicAssistanceHelpRequested: 'yes',
    });
    const notes = state.applicationCreates[0]?.data.notes ?? '';
    expect(notes).toContain('Eligibility screening: on file');
    expect(notes).not.toContain('Receiving unemployment');
    expect(notes).not.toContain('SNAP/WIC');
    expect(notes).not.toContain('Acme Logistics');
    expect(notes).not.toContain('Benefit programs');
  });

  it('persists MAP as a public-assistance program when the applicant selected it', async () => {
    const res = await POST(
      makeRequest({
        snapWic: 'yes',
        publicAssistancePrograms: ['map'],
        publicAssistanceHelpRequested: 'no',
      }),
    );
    expect(res.status).toBe(200);
    expect(state.screeningUpserts[0].create).toMatchObject({
      snapWic: 'yes',
      publicAssistancePrograms: ['map'],
      publicAssistanceHelpRequested: 'no',
    });
  });

  it('clears MAP and other follow-ups when the parent SNAP/WIC answer is no', async () => {
    const res = await POST(
      makeRequest({
        snapWic: 'no',
        publicAssistancePrograms: ['map', 'snap'],
        publicAssistanceHelpRequested: 'yes',
      }),
    );
    expect(res.status).toBe(200);
    expect(state.screeningUpserts[0].create).toMatchObject({
      snapWic: 'no',
      publicAssistancePrograms: [],
      publicAssistanceHelpRequested: null,
    });
  });

  it('rejects an unknown public-assistance program', async () => {
    const res = await POST(makeRequest({ snapWic: 'yes', publicAssistancePrograms: ['medicaid'] }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ reason: 'invalid_field', field: 'publicAssistancePrograms' });
    expect(state.screeningUpserts).toHaveLength(0);
  });

  it('persists unemployment / SNAP / hear-about / ambassador fields on screening upsert', async () => {
    const res = await POST(
      makeRequest({
        eligibilityQ1: 'yes',
        eligibilityQ2: 'yes',
        eligibilityQ3: 'yes',
        eligibilityYesCount: 3,
        eligibilityQualifies: true,
        receivingUnemployment: 'yes',
        exhaustedUnemployment: 'no',
        layoffCompany: 'Acme Logistics',
        snapWic: 'yes',
        hearAbout: 'Partner or community ambassador',
        hearAboutOther: null,
        partnerAmbassadorReferral: 'Ambassador Jane / code-abc',
        primaryBarriers: ['seeking_skills_training', 'employment_gap'],
      }),
    );
    expect(res.status).toBe(200);
    expect(state.screeningUpserts).toHaveLength(1);
    expect(state.screeningUpserts[0].create).toMatchObject({
      q1: 'yes',
      q2: 'yes',
      q3: 'yes',
      receivingUnemployment: 'yes',
      exhaustedUnemployment: 'no',
      layoffCompany: 'Acme Logistics',
      snapWic: 'yes',
      hearAbout: 'Partner or community ambassador',
      partnerAmbassadorReferral: 'Ambassador Jane / code-abc',
      yesCount: 3,
      qualifies: true,
    });
    // WAP-170/172: Application.notes (member export, staff alert) carries a
    // pointer to the screening record, never an answer or the quick-fit flag.
    const notes = state.applicationCreates[0]?.data.notes ?? '';
    expect(notes).toContain('Eligibility screening: on file');
    expect(notes).not.toContain('Quick eligibility');
    expect(notes).not.toContain('Receiving unemployment');
    expect(notes).not.toContain('Exhausted unemployment');
    expect(notes).not.toContain('SNAP/WIC');
    expect(notes).not.toContain('Acme Logistics');
    expect(notes).not.toMatch(/Eligibility Q[123]/);
    // Referral and location lines are unchanged (WAP-171 column scope).
    expect(notes).toContain('Heard about us: Partner or community ambassador');
    expect(notes).toContain('Partner/ambassador referral: Ambassador Jane / code-abc');
    expect(notes).toContain('County: Travis');

    // WS5: confirmation (awaited before response) + admin alert (after()) payloads
    expect(sendApplicationConfirmationEmail).toHaveBeenCalled();
    const confArgs = vi.mocked(sendApplicationConfirmationEmail).mock.calls.at(-1)?.[0];
    expect(confArgs?.eligibility).toMatchObject({
      receivingUnemployment: 'yes',
      snapWic: 'yes',
      layoffCompany: 'Acme Logistics',
      hearAbout: 'Partner or community ambassador',
      partnerAmbassadorReferral: 'Ambassador Jane / code-abc',
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(sendNewApplicationAdminEmail).toHaveBeenCalled();
    const adminArgs = vi.mocked(sendNewApplicationAdminEmail).mock.calls.at(-1)?.[0];
    expect(adminArgs).not.toHaveProperty('eligibility');
    // The explicit staff filing report is saved with the application, then
    // passed unchanged to the post-commit staff notification.
    expect(state.applicationCreates[0]?.data).toMatchObject({ applicationReportSnapshot: adminArgs?.applicationReport });
    expect(JSON.stringify(adminArgs?.applicationReport)).toContain('Acme Logistics');
    expect(adminArgs?.memberId).toBeTruthy();
    expect(adminArgs?.organizationId).toBeTruthy();
    // The staff alert's notes block is the same pointer-only text.
    const alertNotes = adminArgs?.applicationNotes ?? '';
    expect(alertNotes).toContain('Eligibility screening: on file');
    expect(alertNotes).not.toContain('Quick eligibility');
    expect(alertNotes).not.toContain('SNAP/WIC');
    expect(alertNotes).not.toContain('Receiving unemployment');
    expect(alertNotes).not.toContain('Acme Logistics');
  });

  it('writes no screening pointer when the applicant answered no screening question', async () => {
    const res = await POST(
      makeRequest({
        eligibilityQ1: null,
        eligibilityQ2: null,
        eligibilityQ3: null,
        eligibilityQualifies: null,
        eligibilityYesCount: null,
      }),
    );
    expect(res.status).toBe(200);
    const notes = state.applicationCreates[0]?.data.notes ?? '';
    expect(notes).not.toContain('Eligibility screening');
    expect(notes).toContain('County: Travis');
  });

  it('rejects invalid receivingUnemployment values with 400', async () => {
    const res = await POST(makeRequest({ receivingUnemployment: 'sometimes' }));
    expect(res.status).toBe(400);
    expect(state.screeningUpserts).toHaveLength(0);
  });
});

describe('POST /api/apply/signup school enrollment ack emails', () => {
  beforeEach(resetState);

  function schoolPartner(overrides: Partial<PartnerRow> = {}): PartnerRow {
    return {
      id: 'partner-concordia',
      name: 'Concordia High School',
      partnerType: 'high_school',
      contactEmail: 'marianne.rader@chsaustin.org',
      notifyOnEnrollment: true,
      sponsoredEnrollment: true,
      sponsorshipFundingSource: 'PARTNER_ORG',
      sponsorshipTermLabel: '2026',
      sponsorshipStartsAt: null,
      sponsorshipEndsAt: null,
      sponsorshipSeatCap: null,
      schoolDistrict: 'Concordia',
      ...overrides,
    };
  }

  it('sends parent and partner ack emails on under-18 school signup', async () => {
    state.partner = schoolPartner();

    const res = await POST(
      makeRequest({
        referralRef: 'chs2026',
        ageGroup: 'under_18',
        gradeLevel: '11',
        schoolName: 'Concordia High School',
        parentGuardianName: 'Alex Rader',
        parentGuardianEmail: 'parent@example.com',
        primaryBarriers: ['high_school_student'],
        eligibilityQ1: null,
        eligibilityQ2: null,
        county: null,
      }),
    );
    expect(res.status).toBe(200);

    await new Promise((r) => setTimeout(r, 0));

    expect(sendSchoolEnrollmentParentAckEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'parent@example.com',
        parentGuardianName: 'Alex Rader',
        studentName: 'Concordia Student',
        schoolName: 'Concordia High School',
        programInterest: 'IT Support Professional Certificate (IBM)',
      }),
    );
    expect(sendSchoolEnrollmentPartnerAckEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'marianne.rader@chsaustin.org',
        partnerName: 'Concordia High School',
        studentName: 'Concordia Student',
        studentEmail: 'applicant@example.com',
        gradeLevel: '11',
      }),
    );
  });

  it('skips parent ack when not under 18', async () => {
    state.partner = schoolPartner();

    await POST(
      makeRequest({
        referralRef: 'chs2026',
        ageGroup: '18_24',
        gradeLevel: '12',
        primaryBarriers: ['high_school_student'],
        eligibilityQ1: null,
        eligibilityQ2: null,
        county: null,
      }),
    );

    await new Promise((r) => setTimeout(r, 0));

    expect(sendSchoolEnrollmentParentAckEmail).not.toHaveBeenCalled();
    expect(sendSchoolEnrollmentPartnerAckEmail).toHaveBeenCalled();
  });

  it('skips partner ack when notifyOnEnrollment is false', async () => {
    state.partner = schoolPartner({ notifyOnEnrollment: false });

    await POST(
      makeRequest({
        referralRef: 'chs2026',
        ageGroup: 'under_18',
        gradeLevel: '10',
        parentGuardianEmail: 'parent@example.com',
        primaryBarriers: ['high_school_student'],
        eligibilityQ1: null,
        eligibilityQ2: null,
        county: null,
      }),
    );

    await new Promise((r) => setTimeout(r, 0));

    expect(sendSchoolEnrollmentParentAckEmail).toHaveBeenCalled();
    expect(sendSchoolEnrollmentPartnerAckEmail).not.toHaveBeenCalled();
  });

  it('does not send school ack emails for adult WIOA signup', async () => {
    await POST(makeRequest());

    await new Promise((r) => setTimeout(r, 0));

    expect(sendSchoolEnrollmentParentAckEmail).not.toHaveBeenCalled();
    expect(sendSchoolEnrollmentPartnerAckEmail).not.toHaveBeenCalled();
  });

  // Partner tiers + the minor rule (lib/partner/dataAccess.ts). A sponsoring
  // partner of ANY type gets the school apply variant (isSchoolApplyVariant),
  // so this email is not only a high school's; it must follow the same rule
  // as the partner portal.
  function schoolVariantBody(overrides: Record<string, unknown> = {}) {
    return {
      referralRef: 'sponsor2026',
      ageGroup: '18_24',
      gradeLevel: '12',
      primaryBarriers: ['high_school_student'],
      eligibilityQ1: null,
      eligibilityQ2: null,
      county: null,
      ...overrides,
    };
  }

  it('a sponsored referral (restricted) partner is told of an adult applicant without email or grade', async () => {
    state.partner = schoolPartner({
      id: 'partner-affiliate',
      name: 'Neighborhood Referral Network',
      partnerType: 'referral',
      contactEmail: 'affiliate@example.org',
    });

    const res = await POST(makeRequest(schoolVariantBody()));
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 0));

    expect(sendSchoolEnrollmentPartnerAckEmail).toHaveBeenCalledTimes(1);
    const args = vi.mocked(sendSchoolEnrollmentPartnerAckEmail).mock.calls[0]![0];
    expect(args).toMatchObject({
      to: 'affiliate@example.org',
      studentName: 'Concordia Student',
      studentEmail: null,
      gradeLevel: null,
    });
    // "will not see your email": the applicant's address is nowhere in the call.
    expect(JSON.stringify(args)).not.toContain('applicant@example.com');
  });

  it('a sponsored referral partner gets no email at all for an under-18 applicant', async () => {
    state.partner = schoolPartner({ partnerType: 'referral', contactEmail: 'affiliate@example.org' });

    const res = await POST(
      makeRequest(schoolVariantBody({ ageGroup: 'under_18', gradeLevel: '10', parentGuardianEmail: 'parent@example.com' })),
    );
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 0));

    expect(sendSchoolEnrollmentPartnerAckEmail).not.toHaveBeenCalled();
    // The guardian still hears about their own child's application.
    expect(sendSchoolEnrollmentParentAckEmail).toHaveBeenCalledTimes(1);
  });

  it('a community partner gets no email for an under-18 applicant with no FERPA consent', async () => {
    state.partner = schoolPartner({
      name: 'Eastside Community Center',
      partnerType: 'community',
      contactEmail: 'community@example.org',
    });

    const res = await POST(
      makeRequest(schoolVariantBody({ ageGroup: 'under_18', gradeLevel: '11', parentGuardianEmail: 'parent@example.com' })),
    );
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 0));

    expect(sendSchoolEnrollmentPartnerAckEmail).not.toHaveBeenCalled();
  });

  it('a community partner keeps the full view of an adult applicant, email and grade included', async () => {
    state.partner = schoolPartner({ partnerType: 'community', contactEmail: 'community@example.org' });

    await POST(makeRequest(schoolVariantBody()));
    await new Promise((r) => setTimeout(r, 0));

    expect(sendSchoolEnrollmentPartnerAckEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'community@example.org', studentEmail: 'applicant@example.com', gradeLevel: '12' }),
    );
  });

  it('a returning applicant already saved as a minor stays hidden even when this signup says 18-24', async () => {
    state.partner = schoolPartner({ partnerType: 'community', contactEmail: 'community@example.org' });
    state.savedProfile = { isMinor: true, dob: null };

    await POST(makeRequest(schoolVariantBody()));
    await new Promise((r) => setTimeout(r, 0));

    expect(sendSchoolEnrollmentPartnerAckEmail).not.toHaveBeenCalled();
  });

  it('a saved date of birth under 18 hides the applicant from a non-school partner', async () => {
    state.partner = schoolPartner({ partnerType: 'community', contactEmail: 'community@example.org' });
    state.savedProfile = { isMinor: false, dob: new Date(Date.UTC(new Date().getUTCFullYear() - 16, 0, 1)) };

    await POST(makeRequest(schoolVariantBody()));
    await new Promise((r) => setTimeout(r, 0));

    expect(sendSchoolEnrollmentPartnerAckEmail).not.toHaveBeenCalled();
  });

  it('a high-school partner still gets its under-18 student, email included (school enrollment)', async () => {
    state.partner = schoolPartner();

    await POST(
      makeRequest(schoolVariantBody({ ageGroup: 'under_18', gradeLevel: '9', parentGuardianEmail: 'parent@example.com' })),
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(sendSchoolEnrollmentPartnerAckEmail).toHaveBeenCalledWith(
      expect.objectContaining({ studentEmail: 'applicant@example.com', gradeLevel: '9' }),
    );
  });
});

describe('POST /api/apply/signup account-safety guards (9/2/26)', () => {
  beforeEach(() => {
    resetState();
    supabaseGetUser.mockReset();
    supabaseGetUser.mockResolvedValue({ data: { user: null }, error: null } as never);
    supabaseSignUp.mockReset();
    supabaseSignUp.mockResolvedValue({
      data: {
        user: {
          id: 'user-test-1',
          email: 'applicant@example.com',
          identities: [{ id: 'identity-test-1', user_id: 'user-test-1' }],
        },
        session: null,
      },
      error: null,
    } as never);
  });

  it('refuses to create an account while the browser is signed in as someone else', async () => {
    supabaseGetUser.mockResolvedValue({
      data: { user: { id: 'admin-1', email: 'admin@example.com' } },
      error: null,
    } as never);

    const res = await POST(makeRequest());

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('ALREADY_SIGNED_IN');
    expect(body.reason).toBe('already_signed_in');
    expect(body.error).toContain('admin@example.com');
    expect(supabaseSignUp).not.toHaveBeenCalled();
  });

  it('requires staff recovery for an existing legacy identity even when Auth is missing', async () => {
    state.existingAccount = { id: 'old-super-admin-identity' };
    const res = await POST(makeRequest({ email: 'Applicant@Example.COM' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      code: 'ACCOUNT_RECOVERY_REQUIRED',
      reason: 'account_recovery_required',
      error: expect.stringContaining('staff-assisted account recovery'),
    });
    expect(state.emailLookups).toEqual([{
      where: { email: { equals: 'applicant@example.com', mode: 'insensitive' } },
      select: { id: true, email: true },
      take: 25,
    }]);
    expect(supabaseSignUp).not.toHaveBeenCalled();
    expect(state.userUpserts).toEqual([]);
    expect(state.profileUpserts).toEqual([]);
    expect(state.enrollmentUpserts).toEqual([]);
    expect(state.applicationCreates).toEqual([]);
  });

  // `mode: 'insensitive'` compiles to ILIKE, so the applicant's own address is
  // the PATTERN and `_` matches any single character. Treating a pattern hit as
  // "this account exists" hard-blocks a real applicant out of the funnel with a
  // 409 they cannot self-resolve — silently, with no log and no Sentry capture.
  it('lets an applicant whose email contains an underscore through when only a same-shaped row matches', async () => {
    // What ILIKE 'real_person@example.com' returns: a different person.
    state.emailCandidates = [{ id: 'unrelated-member', email: 'real.person@example.com' }];

    const res = await POST(makeRequest({ email: 'real_person@example.com' }));

    expect(res.status).not.toBe(409);
    expect(supabaseSignUp).toHaveBeenCalled();
    expect(state.applicationCreates).toHaveLength(1);
  });

  it('still blocks when the exact address is present among wildcard matches', async () => {
    state.emailCandidates = [
      { id: 'unrelated-member', email: 'real.person@example.com' },
      { id: 'the-real-owner', email: 'real_person@example.com' },
    ];

    const res = await POST(makeRequest({ email: 'real_person@example.com' }));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      code: 'ACCOUNT_RECOVERY_REQUIRED',
      reason: 'account_recovery_required',
      error: expect.stringContaining('staff-assisted account recovery'),
    });
    expect(supabaseSignUp).not.toHaveBeenCalled();
    expect(state.applicationCreates).toEqual([]);
  });

  it('treats an obfuscated existing-user signUp (empty identities) as "already registered"', async () => {
    supabaseSignUp.mockResolvedValue({
      data: {
        user: { id: 'user-existing', email: 'applicant@example.com', identities: [] },
        session: null,
      },
      error: null,
    } as never);

    const res = await POST(makeRequest());

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/already exists/i);
    expect(body.reason).toBe('email_exists');
  });

  it('reports a weak password by reason with clear copy instead of the generic failure (WAP-26)', async () => {
    supabaseSignUp.mockResolvedValue({
      data: { user: null, session: null },
      error: { name: 'AuthWeakPasswordError', code: 'weak_password', status: 422, message: 'Password is known to be weak and easy to guess, please choose a different one.' },
    } as never);

    const res = await POST(makeRequest());

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Choose a stronger password: at least 8 characters, not a commonly used password.',
      reason: 'weak_password',
    });
    expect(state.applicationCreates).toEqual([]);
  });

  function p2002EmailCollision() {
    return {
      code: 'P2002',
      meta: { target: ['email'] },
      message: 'Unique constraint failed on the fields: (`email`)',
    };
  }

  it('preserves an existing unconfirmed Auth identity returned with nonempty identities after an app-email collision', async () => {
    // Supabase Auth returns the real existing unconfirmed user and its email
    // identity on repeated signUp. The response cannot prove this request
    // created that Auth ID, even when identities is nonempty.
    state.userUpsertError = p2002EmailCollision();

    const res = await POST(makeRequest());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      code: 'ACCOUNT_RECOVERY_REQUIRED',
      reason: 'account_recovery_required',
      error: expect.stringContaining('staff-assisted account recovery'),
    });
    expect(getSupabaseAdmin).not.toHaveBeenCalled();
    expect(state.profileUpserts).toEqual([]);
    expect(state.enrollmentUpserts).toEqual([]);
    expect(state.applicationCreates).toEqual([]);
    expect(state.screeningUpserts).toEqual([]);
    expect(state.partnerReferralUpserts).toEqual([]);
    expect(sendApplicationConfirmationEmail).not.toHaveBeenCalled();
    expect(sendNewApplicationAdminEmail).not.toHaveBeenCalled();
    expect(captureApiError).toHaveBeenCalledWith(
      expect.any(Error),
      {
        route: 'POST /api/apply/signup#appEmailCollision',
        extra: {
          collision: 'app_email_unique',
          auth_identity_preserved: true,
        },
      },
    );
    expect(JSON.stringify(vi.mocked(captureApiError).mock.calls)).not.toContain('applicant@example.com');
    expect(JSON.stringify(vi.mocked(captureApiError).mock.calls)).not.toContain('user-test-1');
  });

  it('preserves an Auth identity when signUp does not include identity provenance', async () => {
    supabaseSignUp.mockResolvedValue({
      data: { user: { id: 'user-test-1', email: 'applicant@example.com' }, session: null },
      error: null,
    } as never);
    state.userUpsertError = p2002EmailCollision();

    const res = await POST(makeRequest());

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('ACCOUNT_RECOVERY_REQUIRED');
    expect(getSupabaseAdmin).not.toHaveBeenCalled();
  });

  it('does not process an obfuscated reused Auth identity', async () => {
    supabaseSignUp.mockResolvedValue({
      data: {
        user: { id: 'user-existing', email: 'applicant@example.com', identities: [] },
        session: null,
      },
      error: null,
    } as never);

    const res = await POST(makeRequest());

    expect(res.status).toBe(400);
    expect(getSupabaseAdmin).not.toHaveBeenCalled();
  });

  it('preserves a returned Auth identity after a non-collision database failure', async () => {
    state.userUpsertError = { code: 'P2024', message: 'connection pool timeout' };

    const res = await POST(makeRequest());

    expect(res.status).toBe(500);
    expect(getSupabaseAdmin).not.toHaveBeenCalled();
  });
});

describe('POST /api/apply/signup email lifetime', () => {
  beforeEach(resetState);

  it('awaits the applicant confirmation before responding while the admin alert is retained with after()', async () => {
    let release!: () => void;
    vi.mocked(sendApplicationConfirmationEmail).mockImplementationOnce(
      () => new Promise<{ ok: boolean }>((resolve) => { release = () => resolve({ ok: true }); }),
    );

    let settled = false;
    const pending = POST(makeRequest()).then((res) => { settled = true; return res; });

    await vi.waitFor(() => expect(sendApplicationConfirmationEmail).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    // The response must not be produced while the applicant receipt is still in flight.
    expect(settled).toBe(false);

    release();
    const res = await pending;
    expect(res.status).toBe(200);
    // The admin alert is scheduled through after(): it runs after the response, not before it.
    await new Promise((r) => setTimeout(r, 0));
    expect(sendNewApplicationAdminEmail).toHaveBeenCalledTimes(1);
  });
});

// WAP-240: the response says whether the awaited receipt went out, so the
// confirmation page retries only a failed send instead of emailing twice.
describe('POST /api/apply/signup receiptSent', () => {
  beforeEach(resetState);

  it('reports receiptSent: true when the awaited receipt send succeeded', async () => {
    vi.mocked(sendApplicationConfirmationEmail).mockResolvedValueOnce({ ok: true } as never);
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, receiptSent: true });
  });

  it('reports receiptSent: false, and still creates the account, when the send failed', async () => {
    vi.mocked(sendApplicationConfirmationEmail).mockResolvedValueOnce({ ok: false, error: 'resend down' } as never);
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, receiptSent: false });
    expect(state.applicationCreates).toHaveLength(1);
  });
});

/**
 * A ref that resolves to no partner — a typo, a retired code, or a code that
 * belongs to another tenant — still attributes nobody. Before this, that drop
 * was indistinguishable from organic traffic: nothing was logged and the raw
 * ref was never persisted, so a broken partner link could run for weeks.
 */
describe('POST /api/apply/signup unmatched partner ref', () => {
  beforeEach(resetState);

  function unmatchedRefWarnings() {
    return vi
      .mocked(logger.warn)
      .mock.calls.filter(([message]) => /partner ref/i.test(message));
  }

  it('logs the dropped ref and the resolved organization when no partner matches', async () => {
    state.partner = null;

    const res = await POST(makeRequest({ referralRef: 'Ghost-Ref' }));

    expect(res.status).toBe(200);
    expect(state.applicationCreates[0].data).toMatchObject({ referralPartnerId: null });
    const warnings = unmatchedRefWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0][1]).toEqual({ refFingerprint: '1fc9f8a7c21a3acb', organizationId: 'org-test-1' });
  });

  it('logs the dropped ref that arrived on the cookie rather than the body', async () => {
    state.partner = null;
    state.cookies[PARTNER_REF_COOKIE] = 'ghost-ref';

    await POST(makeRequest());

    expect(unmatchedRefWarnings()[0][1]).toEqual({ refFingerprint: '1fc9f8a7c21a3acb', organizationId: 'org-test-1' });
  });

  it('keeps the applicant out of the dropped-ref log line', async () => {
    state.partner = null;

    await POST(makeRequest({ referralRef: 'ghost-ref', email: 'private.person@example.com' }));

    const logged = JSON.stringify(unmatchedRefWarnings());
    expect(logged).not.toContain('private.person@example.com');
    expect(logged).not.toContain('Concordia Student');
  });

  it('does not echo arbitrary body-supplied referral text into logs', async () => {
    state.partner = null;

    await POST(makeRequest({ referralRef: 'private.person@example.com' }));

    const logged = JSON.stringify(unmatchedRefWarnings());
    expect(logged).not.toContain('private.person@example.com');
    expect(unmatchedRefWarnings()).toHaveLength(1);
  });

  it('logs nothing when the ref resolves, and nothing when there is no ref at all', async () => {
    state.partner = {
      id: 'partner-matched',
      name: 'Matched Partner',
      partnerType: 'community',
      contactEmail: null,
      notifyOnEnrollment: false,
      sponsoredEnrollment: false,
      sponsorshipFundingSource: null,
      sponsorshipTermLabel: null,
      sponsorshipStartsAt: null,
      sponsorshipEndsAt: null,
      sponsorshipSeatCap: null,
      schoolDistrict: null,
    };
    await POST(makeRequest({ referralRef: 'matched-ref' }));
    expect(unmatchedRefWarnings()).toHaveLength(0);

    state.partner = null;
    await POST(makeRequest());
    expect(unmatchedRefWarnings()).toHaveLength(0);
  });
});


/**
 * Partner disclosure acknowledgement (lib/apply/partnerReferralDisclosureCore.ts):
 * recorded on the apply_signup_completed event with the server-resolved partner.
 */
describe('POST /api/apply/signup partner disclosure acknowledgement', () => {
  beforeEach(() => {
    resetState();
    vi.mocked(trackEvent).mockClear();
  });

  const signupMetadata = () => {
    const call = vi.mocked(trackEvent).mock.calls.find(([arg]) => arg.eventName === 'apply_signup_completed');
    return (call?.[0].metadata ?? {}) as Record<string, unknown>;
  };

  function partner(overrides: Record<string, unknown> = {}) {
    return {
      id: 'partner-affiliate',
      name: 'Affiliate Partner',
      partnerType: 'referral',
      contactEmail: null,
      notifyOnEnrollment: false,
      sponsoredEnrollment: false,
      sponsorshipFundingSource: null,
      sponsorshipTermLabel: null,
      sponsorshipStartsAt: null,
      sponsorshipEndsAt: null,
      sponsorshipSeatCap: null,
      schoolDistrict: null,
      ...overrides,
    };
  }

  it('records the disclosure shown for the attributed partner, with its id and tier', async () => {
    state.partner = partner();
    const res = await POST(makeRequest({ referralRef: 'affiliate', partnerDisclosureRef: 'affiliate' }));
    expect(res.status).toBe(200);
    expect(signupMetadata()).toMatchObject({
      partner_disclosure_shown: true,
      partner_disclosure_partner_id: 'partner-affiliate',
      partner_disclosure_tier: 'restricted',
    });
  });

  it('records not-shown when the form disclosed another ref', async () => {
    state.partner = partner({ partnerType: 'community' });
    await POST(makeRequest({ referralRef: 'affiliate', partnerDisclosureRef: 'different' }));
    expect(signupMetadata()).toMatchObject({ partner_disclosure_shown: false, partner_disclosure_tier: 'full' });
  });

  it('records nothing when the ref matched no active partner', async () => {
    state.partner = null;
    await POST(makeRequest({ referralRef: 'unknown', partnerDisclosureRef: 'unknown' }));
    expect(signupMetadata()).not.toHaveProperty('partner_disclosure_shown');
    expect(signupMetadata()).not.toHaveProperty('partner_disclosure_partner_id');
  });
});
