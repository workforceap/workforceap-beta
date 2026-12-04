// @vitest-environment node
/**
 * GET /api/referral-sources is unsigned. Active partner names are listed first
 * (take 100), QA/test labels are dropped, and duplicates of the static menu
 * collapse. A DB throw currently falls back to the static list (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  findMany: vi.fn(),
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

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    partner: { findMany: h.findMany },
  },
}));

const { GET } = await import('@/app/api/referral-sources/route');
const { CENTRAL_TEXAS_REFERRAL_SOURCES } = await import('@/lib/referralSources');

function getRequest() {
  return new Request('http://localhost/api/referral-sources');
}

describe('GET /api/referral-sources', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findMany.mockResolvedValue([]);
  });

  it('lists active partners first, drops QA names, and caps the partner read at 100', async () => {
    h.findMany.mockResolvedValue([
      { name: 'New Community Partner' },
      { name: 'Test Students' },
      { name: 'QA Austin Fixture' },
      { name: 'PurposeWorks / Job Seekers Network' },
    ]);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(h.findMany).toHaveBeenCalledWith({
      where: { active: true },
      orderBy: { name: 'asc' },
      select: { name: true },
      take: 100,
    });
    const body = await res.json();
    expect(body[0]).toBe('New Community Partner');
    expect(body).not.toContain('Test Students');
    expect(body).not.toContain('QA Austin Fixture');
    expect(body.filter((name: string) => name === 'PurposeWorks / Job Seekers Network')).toHaveLength(1);
    expect(body).toEqual(expect.arrayContaining([...CENTRAL_TEXAS_REFERRAL_SOURCES]));
    expect(res.headers.get('Cache-Control')).toBe('public, s-maxage=300, stale-while-revalidate=600');
  });

  it('falls back to the static list when the partner read throws (pinned)', async () => {
    h.findMany.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([...CENTRAL_TEXAS_REFERRAL_SOURCES]);
    expect(res.headers.get('Cache-Control')).toBe('public, s-maxage=60, stale-while-revalidate=120');
  });
});
