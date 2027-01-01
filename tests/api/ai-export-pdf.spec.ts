// @vitest-environment node
/**
 * POST /api/ai/export-pdf is authenticated PDF generation metered in its own
 * `pdf-export:<userId>` bucket (fail closed). Unsigned is 401. Missing text is 400. Bodies over 2 MB
 * serialized are 413 before pdf-lib. Unicode arrows must not 500.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
}));

vi.mock('@/lib/auth/requireMemberAiAccess', () => ({ denyUnlessMemberAiSelfServe: async () => null }));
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

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: vi.fn(),
}));

const { POST } = await import('@/app/api/ai/export-pdf/route');
const { checkAIToolRateLimit } = await import('@/lib/rate-limit');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/export-pdf', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/ai/export-pdf', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    vi.mocked(checkAIToolRateLimit).mockResolvedValue({ success: true });
  });

  it('returns 401 before reading the body when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ text: 'hello export' }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
  });

  it('meters exports in a pdf-export bucket, not the member AI tool quota', async () => {
    const res = await POST(postRequest({ title: 'Skill Mapper' }) as never);
    expect(res.status).toBe(400);
    expect(checkAIToolRateLimit).toHaveBeenCalledWith(`pdf-export:${USER_ID}`);
    expect(checkAIToolRateLimit).not.toHaveBeenCalledWith(USER_ID);
  });

  it('returns 429 before reading the body when over the export bucket', async () => {
    vi.mocked(checkAIToolRateLimit).mockResolvedValue({ success: false, remaining: 0 });
    const res = await POST(postRequest({ text: 'hello export' }) as never);
    expect(res.status).toBe(429);
  });

  it('fails closed with 429 when the limiter throws', async () => {
    vi.mocked(checkAIToolRateLimit).mockRejectedValue(new Error('redis down'));
    const res = await POST(postRequest({ text: 'hello export' }) as never);
    expect(res.status).toBe(429);
  });

  it('never reaches the limiter when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    await POST(postRequest({ text: 'hello export' }) as never);
    expect(checkAIToolRateLimit).not.toHaveBeenCalled();
  });

  it('returns 400 when text is missing', async () => {
    const res = await POST(postRequest({ title: 'Skill Mapper' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'text is required' });
  });

  it('returns 413 when the serialized body is over 2 MB', async () => {
    const res = await POST(postRequest({ text: 'x'.repeat(2 * 1024 * 1024) }) as never);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Input too large' });
  });

  it('returns application/pdf and sanitizes the filename; unicode arrows do not 500', async () => {
    const res = await POST(
      postRequest({
        text: 'Service: 65% \u2192 80% (+15 needed)',
        title: 'Skill Mapper <export>/path',
        toolName: 'Skill Mapper',
      }) as never,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="Skill Mapper exportpath.pdf"',
    );
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.subarray(0, 4).toString()).toBe('%PDF');
  });
});
