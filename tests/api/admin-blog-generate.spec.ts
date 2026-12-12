// @vitest-environment node
/**
 * POST /api/admin/blog/generate spends an LLM call and never persists.
 * Unsigned is 401. Non-admin is 403. Over-quota is currently 429 before the
 * unconfigured-AI 503 (pinned). Missing topic is 400.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isAIConfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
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

vi.mock('@/lib/auth/roles', () => ({
  isAdmin: h.isAdmin,
}));

vi.mock('@/lib/ai/groq', () => ({
  isAIConfigured: h.isAIConfigured,
  chatCompletion: h.chatCompletion,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

const { POST } = await import('@/app/api/admin/blog/generate/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const GENERATED = {
  title: 'Starting in IT support',
  excerpt: 'A first-week plan.',
  content: 'Bring a ticket-queue story to the interview.',
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/admin/blog/generate', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/admin/blog/generate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'admin@example.test' });
    h.isAdmin.mockResolvedValue(true);
    h.isAIConfigured.mockReturnValue(true);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.chatCompletion.mockResolvedValue(JSON.stringify(GENERATED));
  });

  it('returns 401 before admin/rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ topic: 'IT support' }) as never);
    expect(res.status).toBe(401);
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
  });

  it('returns 403 before rate-limit when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await POST(postRequest({ topic: 'IT support' }) as never);
    expect(res.status).toBe(403);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.isAIConfigured).not.toHaveBeenCalled();
  });

  it('returns 429 before the unconfigured-AI check when over quota', async () => {
    h.isAIConfigured.mockReturnValue(false);
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest({ topic: 'IT support' }) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Too many requests' });
    expect(h.isAIConfigured).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 503 after rate-limit when AI is unconfigured', async () => {
    h.isAIConfigured.mockReturnValue(false);
    const res = await POST(postRequest({ topic: 'IT support' }) as never);
    expect(res.status).toBe(503);
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without calling the model', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 when topic is missing', async () => {
    const res = await POST(postRequest({ title: 'No topic' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Topic/angle is required' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('defaults tone/category and interpolates the topic into the model prompt', async () => {
    const res = await POST(postRequest({ topic: 'IT support in Austin', title: 'Week one' }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(GENERATED);
    const [messages] = h.chatCompletion.mock.calls[0];
    expect(messages[0].content).toContain('Informative');
    expect(messages[0].content).toContain('Career Tips');
    expect(messages[1].content).toContain('Week one');
    expect(messages[1].content).toContain('IT support in Austin');
  });

  it('returns 500 when the model returns empty output', async () => {
    h.chatCompletion.mockResolvedValue('');
    const res = await POST(postRequest({ topic: 'IT support' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'No response from AI' });
  });

  it('returns 500 when the model JSON cannot be parsed', async () => {
    h.chatCompletion.mockResolvedValue('not-json');
    const res = await POST(postRequest({ topic: 'IT support' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Generation failed — check your API key or try again' });
  });
});
