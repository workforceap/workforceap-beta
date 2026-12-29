// @vitest-environment node
/**
 * POST /api/admin/blog/ai/suggest-topics spends an LLM call over the latest
 * 20 published posts. Unsigned is 401. Non-admin is 403. Unconfigured AI is
 * 503 before rate-limit. Over-quota is 429 before the published-post read.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isAIConfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  blogFindMany: vi.fn(),
  captureApiError: vi.fn(),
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

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    blogPost: { findMany: h.blogFindMany },
  },
}));

const { POST } = await import('@/app/api/admin/blog/ai/suggest-topics/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SUGGESTION = {
  title: 'CompTIA A+ in Austin',
  slug: 'comptia-a-plus-in-austin',
  excerpt: 'Where the cert actually helps.',
  category: 'Program Spotlight',
  suggestedDate: '2026-12-20',
  reasoning: 'Fills a gap next to the existing IT posts.',
};

function postRequest() {
  return new Request('http://localhost/api/admin/blog/ai/suggest-topics', { method: 'POST' });
}

describe('POST /api/admin/blog/ai/suggest-topics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'admin@example.test' });
    h.isAdmin.mockResolvedValue(true);
    h.isAIConfigured.mockReturnValue(true);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.blogFindMany.mockResolvedValue([
      {
        title: 'Existing IT post',
        category: 'Career Tips',
        excerpt: 'Old',
        publishedAt: new Date('2026-11-01T00:00:00.000Z'),
      },
    ]);
    h.chatCompletion.mockResolvedValue(JSON.stringify([
      SUGGESTION,
      { ...SUGGESTION, title: 'Two' },
      { ...SUGGESTION, title: 'Three' },
      { ...SUGGESTION, title: 'Four' },
    ]));
  });

  it('returns 401 before admin/AI checks when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(401);
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.blogFindMany).not.toHaveBeenCalled();
  });

  it('returns 403 before AI-config when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(403);
    expect(h.isAIConfigured).not.toHaveBeenCalled();
    expect(h.blogFindMany).not.toHaveBeenCalled();
  });

  it('returns 503 before rate-limit when AI is unconfigured', async () => {
    h.isAIConfigured.mockReturnValue(false);
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(503);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.blogFindMany).not.toHaveBeenCalled();
  });

  it('returns 429 before the published-post read when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded. Please try again later.' });
    expect(h.blogFindMany).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('reads 20 published posts, interpolates their titles, and returns at most 3 suggestions', async () => {
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.suggestions).toHaveLength(3);
    expect(body.suggestions[0].title).toBe('CompTIA A+ in Austin');
    expect(h.blogFindMany).toHaveBeenCalledWith({
      where: { published: true },
      select: { title: true, category: true, excerpt: true, publishedAt: true },
      orderBy: { publishedAt: 'desc' },
      take: 20,
    });
    expect(h.chatCompletion.mock.calls[0][0][1].content).toContain('Existing IT post');
  });

  it('returns 500 when the model returns empty output', async () => {
    h.chatCompletion.mockResolvedValue('');
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'No response from AI' });
  });

  it('returns 500 when the model JSON is not an array', async () => {
    h.chatCompletion.mockResolvedValue('{"title":"not-an-array"}');
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Invalid AI response format' });
  });

  it('returns 500 when JSON.parse throws', async () => {
    h.chatCompletion.mockResolvedValue('not-json');
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to generate suggestions. Please try again.' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});
