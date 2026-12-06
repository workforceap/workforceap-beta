// @vitest-environment node
/**
 * GET /api/admin/onet/auto-match ranks WorkforceAP programs for an O*NET
 * code. Unsigned is 401. Non-admin is 403 before the cache read. Missing
 * onetCode 400. A missing occupation returns the empty-cache hint without
 * ranking. llm=true refines the top matches; otherwise rankPrograms stands.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  requireAdmin: vi.fn(),
  findUnique: vi.fn(),
  rankPrograms: vi.fn(),
  refineMatchesWithLlm: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextRequest extends Request {
    get nextUrl() {
      return new URL(this.url);
    }
  }
  return {
    NextRequest: MockNextRequest,
    NextResponse: {
      json: (body: unknown, init?: ResponseInit) =>
        new Response(JSON.stringify(body), {
          ...init,
          headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
        }),
    },
  };
});

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  requireAdmin: h.requireAdmin,
}));

vi.mock('@/lib/career/autoMatch', () => ({
  rankPrograms: h.rankPrograms,
}));

vi.mock('@/lib/career/autoMatchLlmRefine', () => ({
  refineMatchesWithLlm: h.refineMatchesWithLlm,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: { onetOccupation: { findUnique: typeof h.findUnique } }) => unknown) =>
      fn({ onetOccupation: { findUnique: h.findUnique } })),
  },
}));

const { GET } = await import('@/app/api/admin/onet/auto-match/route');
const { NextRequest } = await import('next/server');
const { PROGRAMS } = await import('@/lib/content/programs');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ONET = '15-1232.00';
const OCC = {
  title: 'Computer User Support Specialists',
  description: 'Help desk support',
  jobFamily: 'Computer and Mathematical',
  outlookSummary: 'Average',
  rawJson: { overview: { tags: { job_zone: '3' } } },
  skills: [{ skillName: 'Active Listening' }],
  tasks: [{ taskText: 'Answer user questions' }],
  technologies: [{ technologyName: 'Windows' }],
};
const RANKED = [
  {
    programSlug: 'it-support',
    programTitle: 'IT Support',
    score: 0.82,
    reason: 'Help-desk skills',
    recommendationType: 'primary',
    experienceBand: 'some_experience',
  },
];

function getRequest(query = `onetCode=${ONET}`) {
  const suffix = query ? `?${query}` : '';
  return new NextRequest(`http://localhost/api/admin/onet/auto-match${suffix}`);
}

describe('GET /api/admin/onet/auto-match', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID, email: 'admin@example.test' });
    h.requireAdmin.mockResolvedValue(undefined);
    h.findUnique.mockResolvedValue(OCC);
    h.rankPrograms.mockReturnValue(RANKED);
    h.refineMatchesWithLlm.mockResolvedValue([{ ...RANKED[0], llmReason: 'Clinic help desks hire this first.' }]);
  });

  it('returns 401 before requireAdmin when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.requireAdmin).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('returns 403 before the cache read when requireAdmin throws', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin access required'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.requireAdmin).toHaveBeenCalledWith(ADMIN_ID);
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('returns 400 when onetCode is missing', async () => {
    const res = await GET(getRequest('') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'onetCode required' });
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('returns the empty-cache hint without ranking when the occupation is missing', async () => {
    h.findUnique.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      matches: [],
      hint: 'Occupation not in local cache. Click "Sync from O*NET" first, then try again.',
    });
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { onetCode: ONET },
      include: {
        skills: { select: { skillName: true } },
        tasks: { select: { taskText: true } },
        technologies: { select: { technologyName: true } },
      },
    });
    expect(h.rankPrograms).not.toHaveBeenCalled();
    expect(h.refineMatchesWithLlm).not.toHaveBeenCalled();
  });

  it('ranks from the cached occupation and skips LLM refine by default', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ matches: RANKED });
    expect(h.rankPrograms).toHaveBeenCalledWith(
      expect.objectContaining({
        title: OCC.title,
        jobZone: 3,
        skills: OCC.skills,
        tasks: OCC.tasks,
        technologies: OCC.technologies,
      }),
      PROGRAMS,
    );
    expect(h.refineMatchesWithLlm).not.toHaveBeenCalled();
  });

  it('refines the top 5 matches when llm=true', async () => {
    h.rankPrograms.mockReturnValue([...RANKED, ...Array.from({ length: 6 }, (_, i) => ({ ...RANKED[0], programSlug: `p-${i}` }))]);
    const res = await GET(getRequest(`onetCode=${ONET}&llm=true`) as never);
    expect(res.status).toBe(200);
    expect((await res.json()).matches[0].llmReason).toContain('Clinic help desks');
    expect(h.refineMatchesWithLlm).toHaveBeenCalledTimes(1);
    expect(h.refineMatchesWithLlm.mock.calls[0][1]).toHaveLength(5);
  });

  it('returns 500 when the cache read throws', async () => {
    h.findUnique.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
