// @vitest-environment node
/**
 * POST /api/ai/interview/start leftover spend gates. Unsigned is 401.
 * Unconfigured AI is 503 before rate-limit. Over-quota is 429 before parse.
 * Invalid JSON is 400. Empty model output is 503 without a session.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  denyMemberAi: vi.fn(),
  ifAiUnconfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  findUnique: vi.fn(),
  loadCoachContextBlock: vi.fn(),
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

// Who may use the tool is covered in tests/lib/member-ai-self-serve.spec.ts.
vi.mock('@/lib/auth/requireMemberAiAccess', () => ({
  denyUnlessMemberAiSelfServe: h.denyMemberAi,
}));

vi.mock('@/lib/ai/aiUnavailableResponse', () => ({
  ifAiUnconfigured: h.ifAiUnconfigured,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

vi.mock('@/lib/ai/groq', () => ({
  chatCompletion: h.chatCompletion,
  isAIConfigured: vi.fn(() => true),
}));

vi.mock('@/lib/ai/coachContextBlock', () => ({
  loadCoachContextBlock: h.loadCoachContextBlock,
}));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: typeof prisma) => unknown)(prisma) : Promise.all(arg as unknown[]),
    ),
    user: { findUnique: h.findUnique },
  };
  return { prisma };
});

const { POST } = await import('@/app/api/ai/interview/start/route');
const { _setInterviewSessionRedisForTesting } = await import('@/app/api/ai/interview/_sessionStore');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/interview/start', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : {
          body: typeof body === 'string' ? body : JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        }),
  });
}

describe('POST /api/ai/interview/start leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _setInterviewSessionRedisForTesting(null);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.denyMemberAi.mockResolvedValue(null);
    h.ifAiUnconfigured.mockReturnValue(null);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.findUnique.mockResolvedValue({
      id: USER_ID,
      fullName: 'Pat Rivera',
      enrolledProgram: 'it-support-professional-certificate-google',
    });
    h.loadCoachContextBlock.mockResolvedValue('');
    h.chatCompletion.mockResolvedValue(
      JSON.stringify({
        opening: "Let's practice.",
        question: 'Tell me about a time you handled a difficult ticket.',
        type: 'behavioral',
        category: 'problem_solving',
      }),
    );
  });

  it('returns 401 before AI-config when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ role: 'Help desk' }) as never);
    expect(res.status).toBe(401);
    expect(h.ifAiUnconfigured).not.toHaveBeenCalled();
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('stops at a member-access refusal before quota or spend', async () => {
    h.denyMemberAi.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
    );
    const res = await POST(postRequest({ role: 'Help desk' }) as never);
    expect(res.status).toBe(403);
    expect(h.denyMemberAi).toHaveBeenCalledWith(USER_ID);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 503 before rate-limit when AI is unconfigured', async () => {
    h.ifAiUnconfigured.mockReturnValue(
      new Response(JSON.stringify({ error: 'unconfigured', code: 'ai_unconfigured' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const res = await POST(postRequest({ role: 'Help desk' }) as never);
    expect(res.status).toBe(503);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 429 before member lookup when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: 'Rate limit exceeded. Please try again in a few minutes.',
    });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without calling the model', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 503 when the model returns empty output without storing a session', async () => {
    h.chatCompletion.mockResolvedValue('');
    const res = await POST(postRequest({ role: 'Help desk' }) as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'We could not start the interview. Please try again.',
    });
  });

  it('returns 500 Internal server error when getUser throws', async () => {
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await POST(postRequest({ role: 'Help desk' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
  });
});
