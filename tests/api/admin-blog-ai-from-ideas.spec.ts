// @vitest-environment node
/**
 * POST /api/admin/blog/ai/from-ideas spends an LLM call. Topics mode returns
 * at most 3 suggestions without persist. Draft mode creates an unpublished
 * BlogPost. Unsigned is 401. Non-admin is 403. Unconfigured AI is 503 before
 * rate-limit. Over-quota is 429 before parse.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isAIConfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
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

const { POST } = await import('@/app/api/admin/blog/ai/from-ideas/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const POST_ID = '550e8400-e29b-41d4-a716-446655440098';
const IDEAS = 'Veterans switching into help desk. Austin hiring this spring.';
const TOPIC = {
  title: 'Help desk for veterans',
  slug: 'help-desk-for-veterans',
  excerpt: 'Translate service experience.',
  category: 'Career Tips',
  reasoning: 'Fits the Austin veteran pipeline.',
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/admin/blog/ai/from-ideas', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/admin/blog/ai/from-ideas', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'admin@example.test' });
    h.isAdmin.mockResolvedValue(true);
    h.isAIConfigured.mockReturnValue(true);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.chatCompletion.mockResolvedValue(JSON.stringify([TOPIC, { ...TOPIC, title: 'Two' }, { ...TOPIC, title: 'Three' }, { ...TOPIC, title: 'Four' }]));
    h.blogFindUnique.mockResolvedValue(null);
    h.blogCreate.mockResolvedValue({ id: POST_ID, slug: 'help-desk-for-veterans' });
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before admin/AI checks when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ ideas: IDEAS }) as never);
    expect(res.status).toBe(401);
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 403 before AI-config when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await POST(postRequest({ ideas: IDEAS }) as never);
    expect(res.status).toBe(403);
    expect(h.isAIConfigured).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 503 before rate-limit when AI is unconfigured', async () => {
    h.isAIConfigured.mockReturnValue(false);
    const res = await POST(postRequest({ ideas: IDEAS }) as never);
    expect(res.status).toBe(503);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 429 before parse when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest({ ideas: IDEAS }) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded. Please try again later.' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without calling the model', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 when ideas are blank', async () => {
    const res = await POST(postRequest({ ideas: '   ', mode: 'topics' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Ideas are required' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns at most 3 topic suggestions and does not persist', async () => {
    const res = await POST(postRequest({ ideas: IDEAS }) as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.suggestions).toHaveLength(3);
    expect(body.suggestions[0].title).toBe('Help desk for veterans');
    expect(h.chatCompletion.mock.calls[0][0][1].content).toContain(IDEAS);
    expect(h.blogCreate).not.toHaveBeenCalled();
  });

  it('returns 500 when topics mode is not a JSON array', async () => {
    h.chatCompletion.mockResolvedValue('{"title":"not-an-array"}');
    const res = await POST(postRequest({ ideas: IDEAS, mode: 'topics' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Invalid AI response format' });
    expect(h.blogCreate).not.toHaveBeenCalled();
  });

  it('creates an unpublished draft and currently stores a placeholder when content is empty', async () => {
    h.chatCompletion.mockResolvedValue(JSON.stringify({
      title: 'Help desk for veterans',
      slug: 'help-desk-for-veterans',
      excerpt: 'Translate service experience.',
      category: 'Career Tips',
      content: '   ',
    }));
    const res = await POST(postRequest({ ideas: IDEAS, mode: 'draft' }) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ post: { id: POST_ID, slug: 'help-desk-for-veterans' } });
    expect(h.blogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        title: 'Help desk for veterans',
        published: false,
        content: '(Content to be added)',
        authorName: 'WorkforceAP Team',
      }),
    });
  });

  it('returns 500 when draft persist throws', async () => {
    h.chatCompletion.mockResolvedValue(JSON.stringify({
      title: 'Help desk for veterans',
      slug: 'help-desk-for-veterans',
      content: 'Body',
    }));
    h.blogCreate.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest({ ideas: IDEAS, mode: 'draft' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to create draft. Please try again.' });
  });
});
