// @vitest-environment node
/**
 * POST /api/member/prep-bundle/send emails the caller's own AI tool output.
 * Unsigned is 401. Over-quota is 429 before the bundle read. A `memberEmail`
 * field in the body is ignored so the route cannot be used as an open relay.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  checkContactRateLimit: vi.fn(),
  fetchInterviewPrepBundle: vi.fn(),
  sendInterviewPrepBundleEmail: vi.fn(),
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

vi.mock('@/lib/rate-limit', () => ({
  checkContactRateLimit: h.checkContactRateLimit,
}));

vi.mock('@/lib/member/interviewPrepBundle', () => ({
  fetchInterviewPrepBundle: h.fetchInterviewPrepBundle,
}));

vi.mock('@/lib/email', () => ({
  sendInterviewPrepBundleEmail: h.sendInterviewPrepBundleEmail,
}));

const { POST } = await import('@/app/api/member/prep-bundle/send/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const CALLER_EMAIL = 'pat@example.test';
const BUNDLE_ITEM = {
  toolType: 'resume_rewriter',
  title: 'Resume',
  content: 'SSN 123-45-6789\nPat Rivera, help desk.',
  createdAt: new Date('2026-11-01T00:00:00.000Z'),
};
const COVER_ITEM = {
  toolType: 'cover_letter',
  title: 'Cover Letter',
  content: 'Dear hiring manager…',
  createdAt: new Date('2026-11-02T00:00:00.000Z'),
};

function postRequest(body?: unknown, headers?: Record<string, string>) {
  return new Request('http://localhost/api/member/prep-bundle/send', {
    method: 'POST',
    headers: {
      'x-real-ip': '203.0.113.10',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('POST /api/member/prep-bundle/send', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({
      id: USER_ID,
      email: CALLER_EMAIL,
      user_metadata: { full_name: 'Pat Rivera' },
    });
    h.checkContactRateLimit.mockResolvedValue({ success: true });
    h.fetchInterviewPrepBundle.mockResolvedValue({
      items: [BUNDLE_ITEM, COVER_ITEM],
      generatedAt: new Date('2026-11-29T10:00:00.000Z'),
      empty: false,
    });
    h.sendInterviewPrepBundleEmail.mockResolvedValue({ ok: true });
  });

  it('returns 401 before rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.checkContactRateLimit).not.toHaveBeenCalled();
    expect(h.fetchInterviewPrepBundle).not.toHaveBeenCalled();
    expect(h.sendInterviewPrepBundleEmail).not.toHaveBeenCalled();
  });

  it('returns 429 before the bundle read when over quota', async () => {
    h.checkContactRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Too many requests. Please try again later.' });
    expect(h.checkContactRateLimit).toHaveBeenCalledWith('203.0.113.10');
    expect(h.fetchInterviewPrepBundle).not.toHaveBeenCalled();
    expect(h.sendInterviewPrepBundleEmail).not.toHaveBeenCalled();
  });

  it('ignores a bare spoofed x-forwarded-for header and keys the limiter as unknown', async () => {
    h.checkContactRateLimit.mockResolvedValue({ success: false });
    const spoofedReq = new Request('http://localhost/api/member/prep-bundle/send', {
      method: 'POST',
      headers: {
        'x-forwarded-for': '198.51.100.9',
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    const res = await POST(spoofedReq as never);
    expect(res.status).toBe(429);
    expect(h.checkContactRateLimit).toHaveBeenCalledWith('unknown');
  });

  it('returns 400 on invalid JSON without reading the bundle', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(h.fetchInterviewPrepBundle).not.toHaveBeenCalled();
    expect(h.sendInterviewPrepBundleEmail).not.toHaveBeenCalled();
  });

  it('returns 400 when the bundle is empty', async () => {
    h.fetchInterviewPrepBundle.mockResolvedValue({
      items: [],
      generatedAt: new Date('2026-11-29T10:00:00.000Z'),
      empty: true,
    });
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'No AI tool results yet. Run a few tools first, then come back.',
    });
    expect(h.sendInterviewPrepBundleEmail).not.toHaveBeenCalled();
  });

  it('returns 400 when selectedToolTypes matches nothing', async () => {
    const res = await POST(postRequest({ selectedToolTypes: ['job_tailor'] }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'No items selected to send.' });
    expect(h.sendInterviewPrepBundleEmail).not.toHaveBeenCalled();
  });

  it('returns 400 when the caller has no email', async () => {
    h.getUser.mockResolvedValue({ id: USER_ID, email: '', user_metadata: {} });
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'No email address available.' });
    expect(h.sendInterviewPrepBundleEmail).not.toHaveBeenCalled();
  });

  it('loads the caller userId only, ignores memberEmail, and sends to the caller address', async () => {
    const res = await POST(
      postRequest({
        selectedToolTypes: ['resume_rewriter'],
        memberEmail: 'relay@evil.test',
        to: 'relay@evil.test',
      }) as never,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      sentTo: CALLER_EMAIL,
      itemCount: 1,
    });
    expect(h.fetchInterviewPrepBundle).toHaveBeenCalledWith(USER_ID);
    expect(h.sendInterviewPrepBundleEmail).toHaveBeenCalledWith({
      to: CALLER_EMAIL,
      memberName: 'Pat Rivera',
      bundle: {
        items: [BUNDLE_ITEM],
        generatedAt: expect.any(Date),
      },
    });
    const sent = h.sendInterviewPrepBundleEmail.mock.calls[0][0];
    expect(JSON.stringify(sent)).not.toContain('relay@evil.test');
  });

  it('sends every item when selectedToolTypes is omitted', async () => {
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      sentTo: CALLER_EMAIL,
      itemCount: 2,
    });
    expect(h.sendInterviewPrepBundleEmail.mock.calls[0][0].bundle.items).toEqual([
      BUNDLE_ITEM,
      COVER_ITEM,
    ]);
  });

  it('returns 500 when the bundle read throws', async () => {
    h.fetchInterviewPrepBundle.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({}) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.sendInterviewPrepBundleEmail).not.toHaveBeenCalled();
  });
});
