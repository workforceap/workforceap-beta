// @vitest-environment node
/**
 * GET /api/member/readiness returns the caller's checklist. Unsigned is 401
 * before the section read. Inner load failure currently returns 503 with
 * empty sections (pinned). Outer throw is 500.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getMemberReadinessSections: vi.fn(),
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

vi.mock('@/lib/readiness/memberReadinessSections', () => ({
  getMemberReadinessSections: h.getMemberReadinessSections,
}));

const { GET } = await import('@/app/api/member/readiness/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const SECTIONS = [
  {
    section: 1,
    title: 'Career Path Identified',
    items: [{ key: 'career_path_selected', label: 'Path', type: 'checkbox', completed: true }],
  },
];

function request() {
  return new Request('http://localhost/api/member/readiness');
}

describe('GET /api/member/readiness', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getMemberReadinessSections.mockResolvedValue(SECTIONS);
  });

  it('returns 401 before the checklist read when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(request() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getMemberReadinessSections).not.toHaveBeenCalled();
  });

  it('loads sections for the caller userId only', async () => {
    const res = await GET(request() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sections: SECTIONS });
    expect(h.getMemberReadinessSections).toHaveBeenCalledWith(USER_ID);
  });

  it('returns 503 with empty sections when the checklist load throws (pinned)', async () => {
    h.getMemberReadinessSections.mockRejectedValue(new Error('db down'));
    const res = await GET(request() as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'Failed to load readiness checklist',
      sections: [],
    });
  });

  it('returns 500 when getUser throws', async () => {
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await GET(request() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.getMemberReadinessSections).not.toHaveBeenCalled();
  });
});
