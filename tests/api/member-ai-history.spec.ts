// @vitest-environment node
/**
 * GET /api/member/ai-history returns the caller's saved tool output.
 * Unsigned is 401. Reads are caller userId only. A known tool filter is
 * applied; labels come from the server map. Inner DB throw currently says
 * "Failed to load AI history" (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findMany: vi.fn(),
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      }),
  },
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: { aIToolResult: { findMany: typeof h.findMany } }) => unknown) =>
      fn({ aIToolResult: { findMany: h.findMany } })),
  },
}));

const { GET } = await import('@/app/api/member/ai-history/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-446655440099';
const CREATED = new Date('2026-12-01T12:00:00.000Z');

function getRequest(query = '') {
  return new Request(`http://localhost/api/member/ai-history${query ? `?${query}` : ''}`);
}

describe('GET /api/member/ai-history leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.findMany.mockResolvedValue([
      {
        id: 'r-1',
        toolType: 'resume_rewriter',
        inputSummary: 'Help desk specialist',
        output: 'REPOSITIONED RESUME',
        createdAt: CREATED,
      },
    ]);
  });

  it('returns 401 before the history read when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findMany).not.toHaveBeenCalled();
  });

  it('reads caller userId only and labels the tool', async () => {
    const res = await GET(getRequest('tool=resume_rewriter') as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      results: [
        {
          id: 'r-1',
          toolType: 'resume_rewriter',
          toolLabel: 'Resume Rewriter',
          inputSummary: 'Help desk specialist',
          output: 'REPOSITIONED RESUME',
          createdAt: CREATED.toISOString(),
        },
      ],
    });
    expect(h.findMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, toolType: 'resume_rewriter' },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { id: true, toolType: true, inputSummary: true, output: true, createdAt: true },
    });
    expect(h.findMany.mock.calls[0][0].where.userId).not.toBe(FOREIGN_ID);
  });

  it('currently answers Failed to load AI history when the read throws (pinned)', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to load AI history' });
  });

  it('returns Internal server error when getUser throws', async () => {
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
