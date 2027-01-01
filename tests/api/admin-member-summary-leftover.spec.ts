// @vitest-environment node
/**
 * POST /api/admin/members/[id]/summary leftover gates. Unsigned is 401
 * before lookup. Non-admin is 403 before org. Unconfigured AI currently
 * 200s `{ summary: 'Summary unavailable, try again.' }` before org
 * (pinned). Rate-limit currently 429 after the AI check (pinned). Foreign
 * is 404 without LLM. Last activity currently comes only from the
 * training view, and courseProgress is still ordered by lastUpdatedAt
 * (pinned). The prompt currently includes the stored name and currently
 * omits email (pinned). Throw currently 500 `{ summary: 'Summary
 * unavailable, try again.' }` without echoing upstream text. Reconciled
 * counts stay in admin-member-summary-facts.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  isAIConfigured: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  chatCompletion: vi.fn(),
  findUnique: vi.fn(),
  loadMemberProgramTrainingView: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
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

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

vi.mock('@/lib/ai/groq', () => ({
  isAIConfigured: h.isAIConfigured,
  chatCompletion: h.chatCompletion,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: h.logAuditEvent }));
vi.mock('@/lib/member/memberProgramTrainingView', () => ({
  loadMemberProgramTrainingView: h.loadMemberProgramTrainingView,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function'
        ? (arg as (tx: unknown) => unknown)(prisma)
        : Promise.all(arg as unknown[]);
    }),
    user: { findUnique: h.findUnique },
  },
}));

const { POST } = await import('@/app/api/admin/members/[id]/summary/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440002';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440003';
const PROGRAM = 'data-analytics-professional-certificate-google';

function post(id = MEMBER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/members/${id}/summary`, { method: 'POST' }) as never,
    { params: Promise.resolve({ id }) },
  );
}

function promptText(): string {
  const messages = h.chatCompletion.mock.calls[0]?.[0] as Array<{ content: string }>;
  return messages.map((m) => m.content).join('\n');
}

describe('POST /api/admin/members/[id]/summary leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.isSuperAdmin.mockResolvedValue(false);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.isAIConfigured.mockReturnValue(true);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.chatCompletion.mockResolvedValue('ok');
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
    h.findUnique.mockResolvedValue({
      fullName: 'Pat Rivera',
      email: 'pat@example.test',
      deletedAt: null,
      enrolledProgram: PROGRAM,
      enrolledAt: new Date('2026-03-01T00:00:00Z'),
      assessmentCompleted: true,
      assessmentScorePct: 80,
      wioaReviewStatus: null,
      profile: null,
      courseEnrollments: [{ programSlug: PROGRAM, curriculumVersion: 'legacy-v1', isPrimary: true }],
      courseProgress: [{ courseSlug: 'c1', status: 'COMPLETED', percentComplete: 100 }],
      placementRecord: null,
    });
    h.loadMemberProgramTrainingView.mockResolvedValue({
      completedCount: 1,
      totalCourses: 8,
      progressPercentDisplay: 12,
      allCoursesComplete: false,
      nextIncompleteCourseSlug: 'c2',
      nextIncompleteCourseName: 'Ask questions to make data-driven decisions',
      hasStartedTraining: true,
      lastTrainingActivityAt: new Date('2026-11-05T12:00:00Z'),
    });
  });

  it('returns 401 before lookup when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('returns 403 before org when the caller is not admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await post();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden: admin access required' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('currently 200s before org when AI is not configured', async () => {
    h.isAIConfigured.mockReturnValue(false);
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ summary: 'Summary unavailable, try again.' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('currently 429s after the AI check and before lookup', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await post();
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded. Please try again later.' });
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('returns 404 without LLM for a foreign member', async () => {
    h.findUnique.mockResolvedValue(null);
    const res = await post();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: MEMBER_ID, organizationId: ORG_ID } }),
    );
    expect(h.chatCompletion).not.toHaveBeenCalled();
  });

  it('uses training-view last activity, currently orders courseProgress by lastUpdatedAt, and currently omits email from the prompt', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    const select = h.findUnique.mock.calls[0]?.[0]?.select as {
      courseProgress: { orderBy: unknown; select: Record<string, unknown> };
    };
    expect(select.courseProgress.orderBy).toEqual({ lastUpdatedAt: 'desc' });
    expect(select.courseProgress.select).toEqual({
      courseSlug: true,
      status: true,
      percentComplete: true,
    });
    const prompt = promptText();
    expect(prompt).toContain('Name: Pat Rivera');
    expect(prompt).toContain('Last course activity: 2026-11-05');
    expect(prompt).not.toContain('pat@example.test');
  });

  it('returns 500 without upstream text when org lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getActorOrganizationId.mockRejectedValue(new Error('db.internal:5432'));
    const res = await post();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ summary: 'Summary unavailable, try again.' });
    expect(text).not.toContain('db.internal');
    expect(h.chatCompletion).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
