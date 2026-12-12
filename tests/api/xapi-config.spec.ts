// @vitest-environment node
/**
 * GET /api/xapi/config is a public LRS discovery document. Over-quota is 429
 * before readiness. The payload includes clientId and OAuth URLs but not the
 * client secret. POST is 405.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getClientIpFromRequest: vi.fn(),
  checkXapiConfigGetRateLimit: vi.fn(),
  getXapiReadiness: vi.fn(),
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

vi.mock('@/lib/http/clientIp', () => ({
  getClientIpFromRequest: h.getClientIpFromRequest,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkXapiConfigGetRateLimit: h.checkXapiConfigGetRateLimit,
}));

vi.mock('@/lib/xapi/config', () => ({
  getXapiReadiness: h.getXapiReadiness,
}));

const { GET, POST } = await import('@/app/api/xapi/config/route');

const READINESS = {
  ready: true,
  missing: [] as string[],
  actorMode: 'mbox' as const,
  oauthServerUrl: 'https://www.workforceap.org/api/xapi/oauth/token',
  tenantServerUrl: 'https://www.workforceap.org/api/xapi',
  clientId: 'workforceap-xapi',
};

function getRequest() {
  return new Request('http://localhost/api/xapi/config', {
    headers: { 'x-real-ip': '203.0.113.10' },
  });
}

describe('GET /api/xapi/config', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getClientIpFromRequest.mockReturnValue('203.0.113.10');
    h.checkXapiConfigGetRateLimit.mockResolvedValue({ success: true });
    h.getXapiReadiness.mockReturnValue(READINESS);
  });

  it('returns 429 before readiness when the IP is over quota', async () => {
    h.checkXapiConfigGetRateLimit.mockResolvedValue({ success: false });
    const res = await GET(getRequest());
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Too many requests' });
    expect(h.checkXapiConfigGetRateLimit).toHaveBeenCalledWith('203.0.113.10');
    expect(h.getXapiReadiness).not.toHaveBeenCalled();
  });

  it('keys the limiter as unknown when the request has no client IP (pinned)', async () => {
    h.getClientIpFromRequest.mockReturnValue('unknown');
    h.checkXapiConfigGetRateLimit.mockResolvedValue({ success: false });
    const res = await GET(getRequest());
    expect(res.status).toBe(429);
    expect(h.checkXapiConfigGetRateLimit).toHaveBeenCalledWith('unknown');
    expect(h.getXapiReadiness).not.toHaveBeenCalled();
  });

  it('returns readiness fields without the client secret', async () => {
    const res = await GET(getRequest());
    expect(res.status).toBe(200);
    expect(h.getXapiReadiness).toHaveBeenCalledWith({ request: expect.any(Request) });
    const body = await res.json();
    expect(body).toEqual({
      ready: true,
      missing: [],
      actorMode: 'mbox',
      clientId: 'workforceap-xapi',
      oauthServerUrl: 'https://www.workforceap.org/api/xapi/oauth/token',
      tenantServerUrl: 'https://www.workforceap.org/api/xapi',
    });
    expect(JSON.stringify(body)).not.toMatch(/secret|SECRET|password/i);
  });

  it('returns 500 when readiness throws', async () => {
    h.getXapiReadiness.mockImplementation(() => {
      throw new Error('config boom');
    });
    const res = await GET(getRequest());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('POST /api/xapi/config', () => {
  it('returns 405 with Allow GET', async () => {
    const res = await POST();
    expect(res.status).toBe(405);
    expect(await res.json()).toEqual({ error: 'Method not allowed' });
    expect(res.headers.get('Allow')).toBe('GET');
  });
});
