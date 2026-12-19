// @vitest-environment node
/**
 * POST /api/admin/members/[id]/summary interpolates member PII into an
 * LLM prompt. Unsigned is 401 before SQL. Non-admin is 403 before the
 * unconfigured short-circuit. Training-fact math stays in
 * admin-member-summary-facts.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findUnique: vi.fn(),
  isAIConfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  loadTrainingView: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {},
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  isAdmin: h.isAdmin,
  isSuperAdmin: h.isSuperAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({ user: { findUnique: h.findUnique } }),
    ),
  },
}));

vi.mock('@/lib/ai/groq', () => ({
  isAIConfigured: h.isAIConfigured,
  chatCompletion: h.chatCompletion,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

vi.mock('@/lib/member/memberProgramTrainingView', () => ({
  loadMemberProgramTrainingView: h.loadTrainingView,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
}));

const { POST } = await import('@/app/api/admin/members/[id]/summary/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';
const PROGRAM = 'digital-literacy-empowerment-class';

function memberRow(overrides: Record<string, unknown> = {}) {
  return {
    fullName: 'Jane Doe',
    email: 'jane@example.test',
    deletedAt: null,
    enrolledProgram: PROGRAM,
    enrolledAt: new Date('2026-03-01T00:00:00.000Z'),
    assessmentCompleted: true,
    assessmentScorePct: 80,
    wioaReviewStatus: 'verified',
    profile: { barrierTypes: ['transportation'], employmentStatus: 'unemployed' },
    courseEnrollments: [{ programSlug: PROGRAM, curriculumVersion: 'legacy-v1', isPrimary: true }],
    courseProgress: [],
    placementRecord: {
      employerName: 'Example Co',
      jobTitle: 'Help Desk Analyst',
      startDate: null,
      placedAt: new Date('2026-09-25T00:00:00.000Z'),
    },
    ...overrides,
  };
}

function post(id = MEMBER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/members/${id}/summary`, { method: 'POST' }) as never,
    { params: Promise.resolve({ id }) },
  );
}

function promptText(): string {
  const messages = h.chatCompletion.mock.calls[0][0] as Array<{ role: string; content: string }>;
  return messages.map((m) => m.content).join('\n');
}

describe('POST /api/admin/members/[id]/summary leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findUnique.mockResolvedValue(memberRow());
    h.isAIConfigured.mockReturnValue(true);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.chatCompletion.mockResolvedValue('Jane is on track.');
    h.loadTrainingView.mockResolvedValue(null);
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 403 before the unconfigured short-circuit when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await post();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden: admin access required' });
    expect(h.isAIConfigured).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('currently answers 200 without a lookup when AI is unconfigured', async () => {
    h.isAIConfigured.mockReturnValue(false);
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ summary: 'Summary unavailable, try again.' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('returns 429 after the configured check without a member lookup', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await post();
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded. Please try again later.' });
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 404 without an LLM call for a foreign or deleted member', async () => {
    h.findUnique.mockResolvedValue(null);
    const res = await post(FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID, organizationId: ORG_ID },
      select: expect.objectContaining({ fullName: true, email: true, deletedAt: true }),
    });
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('interpolates name, WIOA, barriers and placement and currently omits email from the prompt', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ summary: 'Jane is on track.' });
    const prompt = promptText();
    expect(prompt).toContain('Name: Jane Doe');
    expect(prompt).toContain('WIOA review status: verified');
    expect(prompt).toContain('Reported barriers: transportation');
    expect(prompt).toContain('Placement: Help Desk Analyst at Example Co (placed 2026-09-25)');
    expect(prompt).not.toContain('jane@example.test');
  });

  it('currently answers 200 with the fallback when the model throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.chatCompletion.mockRejectedValue(new Error('model down'));
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ summary: 'Summary unavailable, try again.' });
    spy.mockRestore();
  });

  it('currently answers 500 with a summary body when the lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findUnique.mockRejectedValue(new Error('db down'));
    const res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ summary: 'Summary unavailable, try again.' });
    spy.mockRestore();
  });
});
