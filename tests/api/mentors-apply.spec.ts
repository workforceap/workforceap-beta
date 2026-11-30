// @vitest-environment node
/**
 * POST /api/mentors/apply validates the body before auth, so unsigned invalid
 * JSON is 400 and unsigned valid JSON is 401 (pinned). A second application
 * is 409. linkedinUrl is currently stored as-is, including javascript:
 * schemes (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findUnique: vi.fn(),
  create: vi.fn(),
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
const validBody = {
  fullName: 'Pat Mentor',
  title: 'Help desk lead',
  company: 'Acme Clinic',
  industry: 'Healthcare IT',
  bio: 'I coach new help-desk hires on ticket queues and Windows imaging.',
  linkedinUrl: 'https://linkedin.com/in/pat-mentor',
  availableHours: 4,
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/mentors/apply', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/mentors/apply', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.findUnique.mockResolvedValue(null);
    h.create.mockResolvedValue({ id: 'mentor-1' });
  });

  it('returns 400 for an invalid body before looking up a mentor row, even when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ fullName: '' }) as never);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Full name is required/i);
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 401 after a valid body when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: 'You must be signed in to apply as a mentor. Please create a member account first.',
    });
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('returns 409 without writing when the caller already has a mentor row', async () => {
    h.findUnique.mockResolvedValue({ id: 'existing' });
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'You already have a mentor application on file.' });
    expect(h.findUnique).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('creates an inactive mentor for the caller and currently stores a javascript: LinkedIn URL (pinned)', async () => {
    const res = await POST(
      postRequest({ ...validBody, linkedinUrl: 'javascript:alert(1)', availableHours: undefined }) as never,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(h.create).toHaveBeenCalledWith({
      data: {
        userId: USER_ID,
        fullName: validBody.fullName,
        title: validBody.title,
        company: validBody.company,
        industry: validBody.industry,
        bio: validBody.bio,
        linkedinUrl: 'javascript:alert(1)',
        availableHours: 2,
        isActive: false,
      },
    });
  });

  it('returns 500 when create throws', async () => {
    h.create.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(validBody) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
