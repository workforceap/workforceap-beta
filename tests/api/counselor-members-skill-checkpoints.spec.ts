// @vitest-environment node
/**
 * GET /api/counselor/members/[memberId]/skill-checkpoints returns a
 * caseload Skill Missions summary. Unsigned is 401 before SQL. Non-staff
 * is 403 before the caseload gate. Access failure is 404 without a
 * member lookup. The route currently loads by id only after access
 * (pinned). Progress evidence is organization-scoped before the summary loader.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  isCounselor: vi.fn(),
  assertStaffCanAccessMemberRecord: vi.fn(),
  findFirst: vi.fn(),
  resolveSkillMissionAssignment: vi.fn(),
  loadSkillMissionSummary: vi.fn(),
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
  isCounselor: h.isCounselor,
}));

vi.mock('@/lib/counselor/staffMemberAccess', () => ({
  assertStaffCanAccessMemberRecord: h.assertStaffCanAccessMemberRecord,
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  crossTenantOK: async (fn: () => unknown) => fn(),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: { user: { findFirst: typeof h.findFirst } }) => unknown) =>
      fn({ user: { findFirst: h.findFirst } })),
  },
}));

vi.mock('@/lib/member/skillMissionCurriculum', () => ({
  resolveSkillMissionAssignment: h.resolveSkillMissionAssignment,
}));

vi.mock('@/lib/member/skillMissions', () => ({
  loadSkillMissionSummary: h.loadSkillMissionSummary,
}));

const { GET } = await import('@/app/api/counselor/members/[memberId]/skill-checkpoints/route');

const COUNSELOR_ID = '550e8400-e29b-41d4-a716-446655440001';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';

const MEMBER_ROW = {
  id: MEMBER_ID,
  organizationId: ORG_ID,
  enrolledProgram: 'google-data-analytics',
  courseEnrollments: [
    {
      organizationId: ORG_ID,
      programSlug: 'google-data-analytics',
      curriculumVersion: 'v1',
      isPrimary: true,
    },
  ],
  courseProgress: [
    { programSlug: 'google-data-analytics', courseSlug: 'foundations-data', courseId: null },
  ],
  courseraCourseProgress: [
    {
      organizationId: ORG_ID,
      programSlug: 'google-data-analytics',
      collectionId: null,
      courseraCourseId: 'course-2',
      isCompleted: true,
      isRemovedFromProgram: false,
    },
  ],
};

function ctx(memberId = MEMBER_ID) {
  return { params: Promise.resolve({ memberId }) };
}

function getRequest(memberId = MEMBER_ID) {
  return new Request(`http://localhost/api/counselor/members/${memberId}/skill-checkpoints`);
}

describe('GET /api/counselor/members/[memberId]/skill-checkpoints leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: COUNSELOR_ID });
    h.isAdmin.mockResolvedValue(false);
    h.isCounselor.mockResolvedValue(true);
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(true);
    h.findFirst.mockResolvedValue(MEMBER_ROW);
    h.resolveSkillMissionAssignment.mockReturnValue({
      programSlug: 'google-data-analytics',
      curriculumVersion: 'v1',
    });
    h.loadSkillMissionSummary.mockResolvedValue({ passedCount: 1, readyCount: 2 });
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isCounselor).not.toHaveBeenCalled();
    expect(h.assertStaffCanAccessMemberRecord).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 403 before caseload when the caller is not staff', async () => {
    h.isCounselor.mockResolvedValue(false);
    h.isAdmin.mockResolvedValue(false);
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.assertStaffCanAccessMemberRecord).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
  });

  it('returns 404 without a member lookup when caseload access fails', async () => {
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(false);
    const res = await GET(getRequest(FOREIGN_ID) as never, ctx(FOREIGN_ID));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(h.assertStaffCanAccessMemberRecord).toHaveBeenCalledWith(COUNSELOR_ID, FOREIGN_ID);
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.loadSkillMissionSummary).not.toHaveBeenCalled();
  });

  it('currently looks up the member by id only after access', async () => {
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(200);
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: MEMBER_ID, deletedAt: null },
      select: {
        id: true,
        enrolledProgram: true,
        courseEnrollments: {
          select: { organizationId: true, programSlug: true, curriculumVersion: true, isPrimary: true },
          orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
        },
        organizationId: true,
        courseProgress: {
          where: { status: 'COMPLETED' },
          select: { programSlug: true, courseSlug: true, courseId: true },
        },
        courseraCourseProgress: {
          orderBy: [{ lastSyncedAt: 'desc' }, { id: 'desc' }],
          select: {
            organizationId: true,
            programSlug: true,
            collectionId: true,
            courseraCourseId: true,
            isCompleted: true,
            isRemovedFromProgram: true,
          },
        },
      },
    });
    expect(h.loadSkillMissionSummary).toHaveBeenCalledWith({
      userId: MEMBER_ID,
      programSlug: 'google-data-analytics',
      curriculumVersion: 'v1',
      completedCourseSlugs: ['foundations-data'],
      completedCourseraCourseIds: ['course-2'],
    });
    expect(await res.json()).toEqual({ summary: { passedCount: 1, readyCount: 2 } });
  });

  it('returns summary null without a loader call when there is no assignment', async () => {
    h.resolveSkillMissionAssignment.mockReturnValue(null);
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ summary: null });
    expect(h.loadSkillMissionSummary).not.toHaveBeenCalled();
  });

  it('returns 404 without a summary when the member row is missing', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Not found' });
    expect(h.loadSkillMissionSummary).not.toHaveBeenCalled();
  });

  it('returns 500 when the member lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findFirst.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never, ctx());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
