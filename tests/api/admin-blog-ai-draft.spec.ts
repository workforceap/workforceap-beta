// @vitest-environment node
/**
 * POST /api/admin/blog/ai/draft spends an LLM call and creates an unpublished
 * BlogPost. Unsigned is 401. Non-admin is 403. Unconfigured AI is 503 before
 * rate-limit. Over-quota is 429 before parse. Save is always published:false.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isAIConfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  isWebSearchConfigured: vi.fn(),
  webSearch: vi.fn(),
  blogFindUnique: vi.fn(),
  blogCreate: vi.fn(),
  auditLog: vi.fn(),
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

vi.mock('@/lib/ai/blogAI', () => ({
  isWebSearchConfigured: h.isWebSearchConfigured,
  webSearch: h.webSearch,
}));

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    blogPost: { findUnique: h.blogFindUnique, create: h.blogCreate },
  },
}));

const { POST } = await import('@/app/api/admin/blog/ai/draft/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const POST_ID = '550e8400-e29b-41d4-a716-446655440099';
const MARKDOWN = '## Start here\n**Apply** to a WorkforceAP program this month.';
const TOPIC = {
  title: 'How to start in IT support',
  slug: 'How To Start In IT Support!!!',
  excerpt: 'A practical first week.',
  category: 'Career Tips',
  reasoning: 'High search intent for career changers.',
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/admin/blog/ai/draft', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/admin/blog/ai/draft', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'admin@example.test' });
    h.isAdmin.mockResolvedValue(true);
    h.isAIConfigured.mockReturnValue(true);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.isWebSearchConfigured.mockReturnValue(false);
    h.webSearch.mockResolvedValue('');
    h.chatCompletion.mockResolvedValue(MARKDOWN);
    h.blogFindUnique.mockResolvedValue(null);
    h.blogCreate.mockResolvedValue({ id: POST_ID, slug: 'how-to-start-in-it-support' });
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before admin/AI checks when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(TOPIC) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.isAIConfigured).not.toHaveBeenCalled();
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 403 before AI-config when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await POST(postRequest(TOPIC) as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.isAdmin).toHaveBeenCalledWith(USER_ID);
    expect(h.isAIConfigured).not.toHaveBeenCalled();
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 503 before rate-limit when AI is unconfigured', async () => {
    h.isAIConfigured.mockReturnValue(false);
    const res = await POST(postRequest(TOPIC) as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'AI service not configured' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 429 before parse when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest(TOPIC) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded. Please try again later.' });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.chatCompletion).not.toHaveBeenCalled();
    expect(h.blogCreate).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without calling the model', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 when title is missing', async () => {
    const res = await POST(postRequest({ slug: 'no-title', excerpt: 'x' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Missing topic data' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('interpolates topic fields, slugs the title, and creates an unpublished post', async () => {
    const res = await POST(postRequest(TOPIC) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ post: { id: POST_ID, slug: 'how-to-start-in-it-support' } });
    const [, options] = h.chatCompletion.mock.calls[0];
    expect(h.chatCompletion.mock.calls[0][0][1].content).toContain('How to start in IT support');
    expect(h.chatCompletion.mock.calls[0][0][1].content).toContain('High search intent for career changers.');
    expect(options).toEqual({ maxTokens: 2000, temperature: 0.7 });
    expect(h.blogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        slug: 'how-to-start-in-it-support',
        title: 'How to start in IT support',
        excerpt: 'A practical first week.',
        content: MARKDOWN,
        authorName: 'WorkforceAP Team',
        category: 'Career Tips',
        published: false,
      }),
    });
    expect(h.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      actorUserId: USER_ID,
      action: 'admin_blog_ai_draft_create',
      targetId: POST_ID,
    }));
  });

  it('appends a collision suffix when the cleaned slug already exists', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    h.blogFindUnique.mockResolvedValue({ id: 'existing' });
    h.blogCreate.mockResolvedValue({ id: POST_ID, slug: `how-to-start-in-it-support-${(1_700_000_000_000).toString(36)}` });
    const res = await POST(postRequest(TOPIC) as never);
    expect(res.status).toBe(200);
    expect(h.blogCreate.mock.calls[0][0].data.slug).toBe(
      `how-to-start-in-it-support-${(1_700_000_000_000).toString(36)}`,
    );
    vi.spyOn(Date, 'now').mockRestore();
  });

  it('returns 500 when the model returns empty output without creating a post', async () => {
    h.chatCompletion.mockResolvedValue('');
    const res = await POST(postRequest(TOPIC) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'No response from AI' });
    expect(h.blogCreate).not.toHaveBeenCalled();
  });

  it('returns 500 when create throws', async () => {
    h.blogCreate.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(TOPIC) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to create draft. Please try again.' });
  });
});
