// @vitest-environment node
/**
 * POST /api/admin/blog/ai/review spends an LLM call and never persists.
 * Unsigned is 401. Non-admin is 403. Over-quota is currently 429 before the
 * unconfigured-AI 503 (pinned). Invalid JSON / missing title+content is 400.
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

const { POST } = await import('@/app/api/admin/blog/ai/review/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const REVIEW = {
  overallScore: 8,
  summary: 'Clear and specific.',
  strengths: ['Practical first week'],
  improvements: ['Name a local employer'],
};
const BODY = {
  title: 'How to start in IT support',
  excerpt: 'A practical first week.',
  content: 'Show up with a ticket-queue story.',
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/admin/blog/ai/review', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/admin/blog/ai/review', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'admin@example.test' });
    h.isAdmin.mockResolvedValue(true);
    h.isAIConfigured.mockReturnValue(true);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.chatCompletion.mockResolvedValue(JSON.stringify(REVIEW));
  });

  it('returns 401 before admin/rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(BODY) as never);
    expect(res.status).toBe(401);
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 403 before rate-limit when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await POST(postRequest(BODY) as never);
    expect(res.status).toBe(403);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.isAIConfigured).not.toHaveBeenCalled();
  });

  it('returns 429 before the unconfigured-AI check when over quota', async () => {
    h.isAIConfigured.mockReturnValue(false);
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest(BODY) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Too many requests' });
    expect(h.isAIConfigured).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 503 after rate-limit when AI is unconfigured', async () => {
    h.isAIConfigured.mockReturnValue(false);
    const res = await POST(postRequest(BODY) as never);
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

  it('returns 400 when title or content is missing', async () => {
    const res = await POST(postRequest({ title: 'Only a title' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Missing title or content' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('interpolates title/excerpt/content and returns the parsed review', async () => {
    const res = await POST(postRequest(BODY) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject(REVIEW);
    const userPrompt = h.chatCompletion.mock.calls[0][0][1].content as string;
    expect(userPrompt).toContain('How to start in IT support');
    expect(userPrompt).toContain('A practical first week.');
    expect(userPrompt).toContain('Show up with a ticket-queue story.');
    expect(h.chatCompletion.mock.calls[0][1]).toEqual({ maxTokens: 800, temperature: 0.3 });
  });

  it('returns 500 when the model returns empty output', async () => {
    h.chatCompletion.mockResolvedValue('');
    const res = await POST(postRequest(BODY) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'No response from AI' });
  });

  it('returns 500 when the model JSON cannot be parsed', async () => {
    h.chatCompletion.mockResolvedValue('not-json');
    const res = await POST(postRequest(BODY) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to review. Please try again.' });
  });
});
