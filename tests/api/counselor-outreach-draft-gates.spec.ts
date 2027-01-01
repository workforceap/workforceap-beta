// @vitest-environment node
/**
 * POST /api/counselor/outreach-draft leftover gates. Unsigned is 401
 * before rate-limit. Non-staff is 403 before org. 429 currently fires
 * before parse (pinned). The route currently resolves the member org
 * before the caseload gate (pinned), so unknown vs unassigned currently
 * differ ("Member not found" vs "Not found"). Draft input currently
 * interpolates firstName and omits email (pinned). Mode selection and
 * WIOA-barrier response stay in counselor-outreach-draft.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isCounselor: vi.fn(),
  isAdmin: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  getSubjectOrganizationId: vi.fn(),
  assertStaffCanAccessMemberRecord: vi.fn(),
  findFirst: vi.fn(),
  classifyMemberTrueInactivity: vi.fn(),
  loadMemberProgramTrainingView: vi.fn(),
  resolveSafeCounselorAttribution: vi.fn(),
  loadSkillMissionSummary: vi.fn(),
  resolveSkillMissionAssignment: vi.fn(),
  draftCounselorOutreach: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({ getUser: h.getUser }));
vi.mock('@/lib/auth/roles', () => ({
  isCounselor: h.isCounselor,
  isAdmin: h.isAdmin,
}));
vi.mock('@/lib/rate-limit', () => ({ checkAIToolRateLimit: h.checkAIToolRateLimit }));
vi.mock('@/lib/tenant/organization', () => ({
  getSubjectOrganizationId: h.getSubjectOrganizationId,
}));
vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: async (_orgId: string, fn: (db: { user: { findFirst: typeof h.findFirst } }) => unknown) =>
    fn({ user: { findFirst: h.findFirst } }),
}));
vi.mock('@/lib/counselor/staffMemberAccess', () => ({
  assertStaffCanAccessMemberRecord: h.assertStaffCanAccessMemberRecord,
}));
vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/member/trueInactivityClassifier', () => ({
  classifyMemberTrueInactivity: h.classifyMemberTrueInactivity,
}));
vi.mock('@/lib/member/memberProgramTrainingView', () => ({
  loadMemberProgramTrainingView: h.loadMemberProgramTrainingView,
}));
vi.mock('@/lib/counselor/safeAttribution', () => ({
  resolveSafeCounselorAttribution: h.resolveSafeCounselorAttribution,
}));
vi.mock('@/lib/member/skillMissions', () => ({
  loadSkillMissionSummary: h.loadSkillMissionSummary,
}));
vi.mock('@/lib/member/skillMissionCurriculum', () => ({
  resolveSkillMissionAssignment: h.resolveSkillMissionAssignment,
}));
vi.mock('@/lib/ai/outreachDrafter', () => ({
  draftCounselorOutreach: h.draftCounselorOutreach,
}));

const { POST } = await import('@/app/api/counselor/outreach-draft/route');

const COUNSELOR_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const UNKNOWN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/counselor/outreach-draft', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
  );
}

describe('POST /api/counselor/outreach-draft leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: COUNSELOR_ID });
    h.isCounselor.mockResolvedValue(true);
    h.isAdmin.mockResolvedValue(false);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.getSubjectOrganizationId.mockResolvedValue(ORG_ID);
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(true);
    h.findFirst.mockResolvedValue({
      id: MEMBER_ID,
      fullName: 'Maya Lin',
      email: 'maya@example.com',
      organizationId: ORG_ID,
      enrolledProgram: 'google-data-analytics',
      assessmentScorePct: 84,
      interviewEligible: false,
      interviewRequestedAt: null,
      interviewCompletedAt: null,
      courseEnrollments: [],
      courseProgress: [],
      courseraCourseProgress: [],
    });
    h.resolveSkillMissionAssignment.mockReturnValue(null);
    h.classifyMemberTrueInactivity.mockResolvedValue({
      verdict: 'making_progress',
      lastActivityAt: new Date(),
      daysSinceAnyActivity: 2,
      activeSources: ['b4b'],
      reasons: [],
    });
    h.loadMemberProgramTrainingView.mockResolvedValue({
      completedCount: 4,
      totalCourses: 8,
      progressPercentDisplay: 50,
    });
    h.resolveSafeCounselorAttribution.mockResolvedValue({
      isNamed: true,
      displayName: 'Alex Rivera',
      sentenceName: 'Alex Rivera',
      subjectName: 'Alex Rivera',
      counselorUserId: COUNSELOR_ID,
    });
    h.draftCounselorOutreach.mockResolvedValue({
      subject: 'Checking in',
      body: 'Hi Maya — keep going.',
      recommendedMode: 'momentum',
      evidenceUsed: ['progress'],
      generatedBy: 'template',
    });
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({ memberId: MEMBER_ID });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.getSubjectOrganizationId).not.toHaveBeenCalled();
  });

  it('returns 403 before rate-limit when the caller is not staff', async () => {
    h.isCounselor.mockResolvedValue(false);
    h.isAdmin.mockResolvedValue(false);
    const res = await post({ memberId: MEMBER_ID });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('currently rate-limits before parse', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await post('not-json');
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: 'Rate limit exceeded. Please try again in a few minutes.',
    });
    expect(h.getSubjectOrganizationId).not.toHaveBeenCalled();
  });

  it('returns 400 without an org lookup when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.getSubjectOrganizationId).not.toHaveBeenCalled();
  });

  it('currently uses the first Zod message when memberId is missing', async () => {
    const res = await post({});
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Required' });
    expect(h.getSubjectOrganizationId).not.toHaveBeenCalled();
  });

  it('currently looks up org before caseload, so unknown vs unassigned differ', async () => {
    h.getSubjectOrganizationId.mockRejectedValue(new Error('no org'));
    const unknown = await post({ memberId: UNKNOWN_ID });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Member not found' });
    expect(h.assertStaffCanAccessMemberRecord).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();

    h.getSubjectOrganizationId.mockResolvedValue(ORG_ID);
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(false);
    const unassigned = await post({ memberId: MEMBER_ID });
    expect(unassigned.status).toBe(404);
    expect(await unassigned.json()).toEqual({ error: 'Not found' });
    expect(h.getSubjectOrganizationId).toHaveBeenCalledWith(MEMBER_ID);
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.draftCounselorOutreach).not.toHaveBeenCalled();
  });

  it('drafts under the actor caseload and currently omits email from the prompt input', async () => {
    const res = await post({ memberId: MEMBER_ID, mode: 'auto', channel: 'message' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.generatedBy).toBe('template');
    expect(h.draftCounselorOutreach).toHaveBeenCalledWith(
      expect.objectContaining({
        memberFirstName: 'Maya',
        channel: 'message',
      }),
      'auto',
    );
    const input = h.draftCounselorOutreach.mock.calls[0][0] as Record<string, unknown>;
    expect(JSON.stringify(input)).not.toContain('maya@example.com');
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: COUNSELOR_ID,
        action: 'counselor.outreach_draft_generated',
        targetType: 'User',
        targetId: MEMBER_ID,
      }),
    );
  });

  it('returns 500 when draft generation throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.draftCounselorOutreach.mockRejectedValue(new Error('provider down'));
    const res = await post({ memberId: MEMBER_ID });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
