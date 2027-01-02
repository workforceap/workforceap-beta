// @vitest-environment node
/**
 * POST /api/apply/confirmation-email is an unauthenticated send path.
 * Over-quota is 429 before parse. Missing or spoofed bare x-forwarded-for
 * keys the limiter as "unknown"; trusted proxy headers resolve the real client
 * IP via getClientIpFromRequest. A recent application must exist before the
 * branded email is sent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  checkConfirmationEmailRateLimit: vi.fn(),
  checkConfirmationEmailEmailRateLimit: vi.fn(),
  findFirst: vi.fn(),
  sendApplicationConfirmationEmail: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextRequest extends Request {}
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextRequest: MockNextRequest, NextResponse: MockNextResponse };
});

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkConfirmationEmailRateLimit: h.checkConfirmationEmailRateLimit,
  checkConfirmationEmailEmailRateLimit: h.checkConfirmationEmailEmailRateLimit,
}));

vi.mock('@/lib/email', () => ({
  sendApplicationConfirmationEmail: h.sendApplicationConfirmationEmail,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    application: { findFirst: h.findFirst },
  },
}));

const { POST } = await import('@/app/api/apply/confirmation-email/route');

function postRequest(body?: unknown, headers?: Record<string, string>) {
  return new Request('http://localhost/api/apply/confirmation-email', {
    method: 'POST',
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

const VALID = { email: 'pat@example.test', fullName: 'Pat Rivera' };

describe('POST /api/apply/confirmation-email leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.checkConfirmationEmailRateLimit.mockResolvedValue({ success: true });
    h.checkConfirmationEmailEmailRateLimit.mockResolvedValue({ success: true });
    h.findFirst.mockResolvedValue({ id: 'app-1' });
    h.sendApplicationConfirmationEmail.mockResolvedValue({ ok: true });
  });

  it('returns 429 before parse when the IP limiter is over quota and currently keys missing IP as unknown', async () => {
    h.checkConfirmationEmailRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded' });
    expect(h.checkConfirmationEmailRateLimit).toHaveBeenCalledWith('unknown');
    expect(h.checkConfirmationEmailEmailRateLimit).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.sendApplicationConfirmationEmail).not.toHaveBeenCalled();
  });

  it('ignores a bare spoofed x-forwarded-for header and keys the IP limiter as unknown', async () => {
    h.checkConfirmationEmailRateLimit.mockResolvedValue({ success: false });
    await POST(
      postRequest(VALID, { 'x-forwarded-for': '198.51.100.1, 203.0.113.40' }) as never,
    );
    expect(h.checkConfirmationEmailRateLimit).toHaveBeenCalledWith('unknown');
  });

  it('keys the IP limiter with the trusted proxy client IP instead of a spoofed first x-forwarded-for hop', async () => {
    h.checkConfirmationEmailRateLimit.mockResolvedValue({ success: false });
    await POST(
      postRequest(VALID, {
        'x-vercel-id': 'iad1::abc',
        'x-forwarded-for': '198.51.100.1, 203.0.113.40',
      }) as never,
    );
    expect(h.checkConfirmationEmailRateLimit).toHaveBeenCalledWith('203.0.113.40');
  });

  it('returns 400 on invalid JSON without looking up an application', async () => {
    const res = await POST(postRequest('{', { 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid request' });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.sendApplicationConfirmationEmail).not.toHaveBeenCalled();
  });

  it('returns 429 on the email limiter after parse and before the application lookup', async () => {
    h.checkConfirmationEmailEmailRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest(VALID, { 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(429);
    expect(h.checkConfirmationEmailEmailRateLimit).toHaveBeenCalledWith(VALID.email);
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.sendApplicationConfirmationEmail).not.toHaveBeenCalled();
  });

  it('looks up a recent application by User.email and interpolates fullName on send', async () => {
    const res = await POST(postRequest(VALID, { 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: {
        user: { is: { email: VALID.email } },
        createdAt: { gte: expect.any(Date) },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
      take: 1,
    });
    expect(h.sendApplicationConfirmationEmail).toHaveBeenCalledWith({
      to: VALID.email,
      fullName: 'Pat Rivera',
      applicationId: 'app-1',
    });
  });

  it('returns 500 when the application lookup throws', async () => {
    h.findFirst.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(VALID, { 'x-real-ip': '203.0.113.40' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.sendApplicationConfirmationEmail).not.toHaveBeenCalled();
  });
});
