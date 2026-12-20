import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  isCounselor: vi.fn(),
  isAdmin: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  getSubjectOrganizationId: vi.fn(),
  assertStaffCanAccessMemberRecord: vi.fn(),
  userFindFirst: vi.fn(),
  classifyMemberTrueInactivity: vi.fn(),
  loadMemberProgramTrainingView: vi.fn(),
  resolveSafeCounselorAttribution: vi.fn(),
  loadSkillMissionSummary: vi.fn(),
  claudeChat: vi.fn(),
  auditLog: vi.fn(),
  sendEmail: vi.fn(),
  messageCreate: vi.fn(),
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
  withApiGuc: <T extends (...args: never[]) => unknown>(fn: T) => fn,
}));

vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/auth/roles', () => ({ isCounselor: mocks.isCounselor, isAdmin: mocks.isAdmin }));
vi.mock('@/lib/rate-limit', () => ({ checkAIToolRateLimit: mocks.checkAIToolRateLimit }));
vi.mock('@/lib/tenant/organization', () => ({ getSubjectOrganizationId: mocks.getSubjectOrganizationId }));
vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: async (_orgId: string, fn: (db: unknown) => Promise<unknown>) =>
    fn({ user: { findFirst: mocks.userFindFirst } }),
}));
vi.mock('@/lib/counselor/staffMemberAccess', () => ({
  assertStaffCanAccessMemberRecord: mocks.assertStaffCanAccessMemberRecord,
}));
vi.mock('@/lib/audit', () => ({ auditLog: mocks.auditLog }));
vi.mock('@/lib/member/trueInactivityClassifier', () => ({
  classifyMemberTrueInactivity: mocks.classifyMemberTrueInactivity,
}));
vi.mock('@/lib/member/memberProgramTrainingView', () => ({
  loadMemberProgramTrainingView: mocks.loadMemberProgramTrainingView,
}));
vi.mock('@/lib/counselor/safeAttribution', () => ({
  resolveSafeCounselorAttribution: mocks.resolveSafeCounselorAttribution,
}));
vi.mock('@/lib/member/skillMissions', () => ({
  loadSkillMissionSummary: mocks.loadSkillMissionSummary,
}));
vi.mock('@/lib/ai/anthropicChat', () => ({
  claudeChat: mocks.claudeChat,
}));
vi.mock('@/lib/ai/postProcess', () => ({
  sanitizeAIOutput: (s: string) => s.trim(),
}));

describe('POST /api/counselor/outreach-draft', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getUser.mockResolvedValue({ id: 'counselor-1' });
    mocks.isCounselor.mockResolvedValue(true);
    mocks.isAdmin.mockResolvedValue(false);
    mocks.checkAIToolRateLimit.mockResolvedValue({ success: true });
    mocks.getSubjectOrganizationId.mockResolvedValue('org-1');
    mocks.assertStaffCanAccessMemberRecord.mockResolvedValue(true);
    mocks.auditLog.mockResolvedValue(undefined);
    mocks.userFindFirst.mockResolvedValue({
      organizationId: 'org-1',
      id: 'member-1',
      fullName: 'Maya Lin',
      email: 'maya@example.com',
      enrolledProgram: 'google-data-analytics',
      assessmentScorePct: 84,
      interviewEligible: false,
      interviewRequestedAt: null,
      interviewCompletedAt: null,
      courseEnrollments: [],
      courseProgress: [],
      courseraCourseProgress: [],
    });
    mocks.classifyMemberTrueInactivity.mockResolvedValue({
      verdict: 'making_progress',
      lastActivityAt: new Date(),
      daysSinceAnyActivity: 2,
      activeSources: ['b4b'],
      reasons: [],
    });
    mocks.loadMemberProgramTrainingView.mockResolvedValue({
      completedCount: 4,
      totalCourses: 8,
      progressPercentDisplay: 50,
    });
    mocks.resolveSafeCounselorAttribution.mockResolvedValue({
      isNamed: true,
      displayName: 'Alex Rivera',
      sentenceName: 'Alex Rivera',
      subjectName: 'Alex Rivera',
      counselorUserId: 'counselor-1',
    });
    mocks.loadSkillMissionSummary.mockResolvedValue(null);
    mocks.claudeChat.mockResolvedValue(null);
  });

  it('returns 401 when unauthenticated', async () => {
    mocks.getUser.mockResolvedValue(null);
    const { POST } = await import('@/app/api/counselor/outreach-draft/route');
    const res = await POST(
      new Request('http://localhost/api/counselor/outreach-draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ memberId: 'member-1' }),
      }) as never,
    );
    expect(res.status).toBe(401);
  });

  it('returns 403 for non-staff member role', async () => {
    mocks.isCounselor.mockResolvedValue(false);
    mocks.isAdmin.mockResolvedValue(false);
    const { POST } = await import('@/app/api/counselor/outreach-draft/route');
    const res = await POST(
      new Request('http://localhost/api/counselor/outreach-draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ memberId: 'member-1' }),
      }) as never,
    );
    expect(res.status).toBe(403);
  });

  it('returns 404 when counselor is not assigned to member', async () => {
    mocks.assertStaffCanAccessMemberRecord.mockResolvedValue(false);
    const { POST } = await import('@/app/api/counselor/outreach-draft/route');
    const res = await POST(
      new Request('http://localhost/api/counselor/outreach-draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ memberId: 'member-unassigned' }),
      }) as never,
    );
    expect(res.status).toBe(404);
  });

  it('keeps a previous organization program out of the outreach draft', async () => {
    const programSlug = 'digital-literacy-empowerment-class';
    mocks.userFindFirst.mockResolvedValueOnce({
      id: 'member-1', organizationId: 'org-1', enrolledProgram: programSlug,
      courseEnrollments: [{ organizationId: 'old', programSlug, isPrimary: true, curriculumVersion: 'legacy-v1' }],
      courseProgress: [{ programSlug, courseSlug: 'private-course', lastActivityAt: new Date() }],
      courseraCourseProgress: [],
    });
    const { POST } = await import('@/app/api/counselor/outreach-draft/route');
    const res = await POST(new Request('http://localhost/draft', {
      method: 'POST', body: JSON.stringify({ memberId: 'member-1' }),
    }) as never);
    expect(res.status).toBe(404);
    expect(mocks.loadMemberProgramTrainingView).not.toHaveBeenCalled();
    expect(mocks.loadSkillMissionSummary).not.toHaveBeenCalled();
    expect(mocks.claudeChat).not.toHaveBeenCalled();
  });

  it('selects modes cleanly from verified signals', async () => {
    const { selectRecommendedOutreachMode } = await import('@/lib/ai/outreachDrafter');
    expect(
      selectRecommendedOutreachMode(
        { verdict: 'making_progress', interviewEligible: false, interviewCompleted: false },
        'auto',
      ),
    ).toBe('momentum');
    expect(
      selectRecommendedOutreachMode(
        { verdict: 'sync_unverified', interviewEligible: false, interviewCompleted: false },
        'auto',
      ),
    ).toBe('sync_check');
    expect(
      selectRecommendedOutreachMode(
        { verdict: 'making_progress', interviewEligible: true, interviewCompleted: false },
        'auto',
      ),
    ).toBe('interview_ready');
    expect(
      selectRecommendedOutreachMode(
        { verdict: 'true_inactivity', interviewEligible: false, interviewCompleted: false },
        'auto',
      ),
    ).toBe('stuck_check_in');
  });

  it('falls back to template draft when claudeChat returns null and never exposes WIOA barriers', async () => {
    const { POST } = await import('@/app/api/counselor/outreach-draft/route');
    const res = await POST(
      new Request('http://localhost/api/counselor/outreach-draft', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ memberId: 'member-1', mode: 'auto', channel: 'message' }),
      }) as never,
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.generatedBy).toBe('template');
    expect(body.draft.recommendedMode).toBe('momentum');
    expect(body.draft.body).toContain('Maya');
    expect(JSON.stringify(body)).not.toMatch(/disability|justice|housing|barrier|wioa/i);
    expect(mocks.sendEmail).not.toHaveBeenCalled();
    expect(mocks.messageCreate).not.toHaveBeenCalled();
  });
});
