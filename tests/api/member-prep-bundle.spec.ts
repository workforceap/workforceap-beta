// @vitest-environment node
/**
 * GET /api/member/prep-bundle returns the caller's latest AI tool output.
 * Unsigned is 401. The bundle lookup is caller userId only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  fetchInterviewPrepBundle: vi.fn(),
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

vi.mock('@/lib/member/interviewPrepBundle', () => ({
  fetchInterviewPrepBundle: h.fetchInterviewPrepBundle,
}));

const { GET } = await import('@/app/api/member/prep-bundle/route');

function getRequest() {
  return new Request('http://localhost/api/member/prep-bundle');
}

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const CREATED_AT = new Date('2026-11-01T00:00:00.000Z');
const GENERATED_AT = new Date('2026-11-29T10:00:00.000Z');

describe('GET /api/member/prep-bundle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.fetchInterviewPrepBundle.mockResolvedValue({
      items: [
        {
          toolType: 'resume_rewriter',
          title: 'Resume',
          content: 'SSN 123-45-6789\nPat Rivera, help desk.',
          createdAt: CREATED_AT,
        },
      ],
      generatedAt: GENERATED_AT,
      empty: false,
    });
  });

  it('returns 401 before the bundle read when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.fetchInterviewPrepBundle).not.toHaveBeenCalled();
  });

  it('loads the caller userId only and serializes ISO dates', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [
        {
          toolType: 'resume_rewriter',
          title: 'Resume',
          content: 'SSN 123-45-6789\nPat Rivera, help desk.',
          createdAt: CREATED_AT.toISOString(),
        },
      ],
      generatedAt: GENERATED_AT.toISOString(),
      empty: false,
    });
    expect(h.fetchInterviewPrepBundle).toHaveBeenCalledWith(USER_ID);
    expect(h.fetchInterviewPrepBundle).toHaveBeenCalledTimes(1);
  });

  it('returns 500 when the bundle read throws', async () => {
    h.fetchInterviewPrepBundle.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
