// @vitest-environment node
/**
 * GET /api/member/eligibility returns the caller's own eligibility snapshot.
 * Unsigned is 401 before the user read. Lookup is caller userId only.
 * Email and screening answers are PII. Missing row is 404.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findUnique: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextResponse: MockNextResponse };
});

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: typeof prisma) => unknown)(prisma) : Promise.all(arg as unknown[]),
    ),
    user: { findUnique: h.findUnique },
  };
  return { prisma };
});

const { GET } = await import('@/app/api/member/eligibility/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const CALLER_EMAIL = 'pat@example.test';

function getRequest() {
  return new Request('http://localhost/api/member/eligibility');
}

describe('GET /api/member/eligibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID, email: CALLER_EMAIL });
    h.findUnique.mockResolvedValue({
      fullName: 'Pat Rivera',
      email: CALLER_EMAIL,
      wioaQualificationJson: {
        eligibilityForm: { ageGroup: '25_50', county: 'Travis', q1: 'yes' },
      },
      profile: { city: 'Austin', state: 'TX', zip: '78701', barrierTypes: ['transportation'] },
      applyEligibilityScreenings: [
        {
          q1: 'yes',
          q2: 'no',
          q3: null,
          receivingUnemployment: null,
          exhaustedUnemployment: null,
          layoffCompany: null,
          snapWic: 'yes',
          publicAssistancePrograms: ['SNAP'],
          publicAssistanceHelpRequested: 'yes',
          hearAbout: 'partner',
          hearAboutOther: null,
          partnerAmbassadorReferral: 'Ada Partner',
        },
      ],
    });
  });

  it('returns 401 before the user read when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('reads only the caller userId and returns email plus screening PII', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      fullName: 'Pat Rivera',
      email: CALLER_EMAIL,
      ageGroup: '25_50',
      county: 'Travis',
      city: 'Austin',
      state: 'TX',
      zip: '78701',
      primaryBarriers: ['transportation'],
      q1: 'yes',
      q2: 'no',
      q3: null,
      receivingUnemployment: null,
      exhaustedUnemployment: null,
      layoffCompany: null,
      snapWic: 'yes',
      publicAssistancePrograms: ['SNAP'],
      publicAssistanceHelpRequested: 'yes',
      hearAbout: 'partner',
      hearAboutOther: null,
      partnerAmbassadorReferral: 'Ada Partner',
    });
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: expect.objectContaining({
        email: true,
        applyEligibilityScreenings: expect.objectContaining({ take: 1 }),
      }),
    });
  });

  it('returns 404 without screening PII when the caller row is missing', async () => {
    h.findUnique.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'User not found' });
  });

  it('returns 500 when the user read throws', async () => {
    h.findUnique.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
