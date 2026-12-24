// @vitest-environment node
/**
 * POST /api/mentors/apply writes a pending mentor row for the caller.
 * Unsigned is 401 before parse. Existing rows 409 without create. Create
 * uses caller userId and isActive false. Missing fullName currently says
 * "Required" (pinned). LinkedIn http(s) lives in sec-pack-2b-url-ssrf.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findUnique: vi.fn(),
  create: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    mentor: { findUnique: h.findUnique, create: h.create },
  },
}));

const { POST } = await import('@/app/api/mentors/apply/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const VALID = {
  fullName: 'Pat Rivera',
  title: 'Help desk lead',
  company: 'Acme',
  industry: 'IT',
  bio: 'Ten years supporting inventory systems and first-line tickets.',
  linkedinUrl: 'https://www.linkedin.com/in/pat',
  availableHours: 4,
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/mentors/apply', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('POST /api/mentors/apply leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.findUnique.mockResolvedValue(null);
    h.create.mockResolvedValue({ id: 'mentor-1' });
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: 'You must be signed in to apply as a mentor. Please create a member account first.',
    });
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without lookup', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('currently says Required when fullName is missing', async () => {
    const rest = { title: VALID.title, company: VALID.company, industry: VALID.industry, bio: VALID.bio };
    const res = await POST(postRequest(rest) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Required' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 409 without create when the caller already applied', async () => {
    h.findUnique.mockResolvedValue({ id: 'mentor-existing', userId: USER_ID });
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'You already have a mentor application on file.' });
    expect(h.findUnique).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('creates a pending row for the caller userId', async () => {
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(h.create).toHaveBeenCalledWith({
      data: {
        userId: USER_ID,
        fullName: VALID.fullName,
        title: VALID.title,
        company: VALID.company,
        industry: VALID.industry,
        bio: VALID.bio,
        linkedinUrl: VALID.linkedinUrl,
        availableHours: 4,
        isActive: false,
      },
    });
  });

  it('defaults availableHours to 2 and stores a blank LinkedIn as null', async () => {
    const res = await POST(postRequest({ ...VALID, linkedinUrl: '', availableHours: undefined }) as never);
    expect(res.status).toBe(200);
    expect(h.create.mock.calls[0][0].data.linkedinUrl).toBeNull();
    expect(h.create.mock.calls[0][0].data.availableHours).toBe(2);
  });

  it('returns 500 when create throws', async () => {
    h.create.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
