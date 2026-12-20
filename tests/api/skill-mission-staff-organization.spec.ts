import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSkillMissionEventKey, resolveSkillMissionsForCurriculum } from '@/lib/member/skillMissionCurriculum';

const f = vi.hoisted(() => ({
  findFirst: vi.fn(), record: vi.fn(), summary: vi.fn(), definition: vi.fn(),
}));
vi.mock('@/lib/db/withRequestGuc', () => ({ withApiGuc: (handler: unknown) => handler }));
vi.mock('@/lib/auth/server', () => ({ getUser: async () => ({ id: 'staff' }) }));
vi.mock('@/lib/auth/roles', () => ({ isAdmin: async () => true, isCounselor: async () => true }));
vi.mock('@/lib/tenant/organization', () => ({ getActorOrganizationId: async () => 'current' }));
vi.mock('@/lib/tenant/withTenantScope', () => ({ crossTenantOK: (fn: () => unknown) => fn() }));
vi.mock('@/lib/counselor/staffMemberAccess', () => ({ assertStaffCanAccessMemberRecord: async () => true }));
vi.mock('@/lib/db/prisma', () => ({
  prisma: { $transaction: (fn: (tx: unknown) => unknown) => fn({ user: { findFirst: f.findFirst } }) },
}));
vi.mock('@/lib/member/skillMissions', () => ({
  recordMissionResult: f.record, loadSkillMissionSummary: f.summary, getMissionDefinitionForKey: f.definition,
}));
vi.mock('@/lib/audit', () => ({ auditLog: vi.fn(async () => undefined) }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: vi.fn(async () => undefined) }));

import { POST } from '@/app/api/admin/members/[id]/skill-checkpoints/route';
import { GET } from '@/app/api/counselor/members/[memberId]/skill-checkpoints/route';

const programSlug = 'digital-literacy-empowerment-class';
const curriculumVersion = 'legacy-v1';
const [mission] = resolveSkillMissionsForCurriculum({ programSlug, curriculumVersion });
const checkpointKey = buildSkillMissionEventKey({ programSlug, curriculumVersion, missionCourseSlug: mission!.definition.courseSlug });
const previous = { programSlug, curriculumVersion, organizationId: 'previous', isPrimary: true };
const current = { ...previous, organizationId: 'current', isPrimary: false };
const member = {
  id: 'member', organizationId: 'current', enrolledProgram: programSlug,
  courseEnrollments: [previous], courseProgress: [],
  courseraCourseProgress: [{
    programSlug, organizationId: 'previous', courseraCourseId: 'excluded', courseraCourseSlug: 'foreign',
    isCompleted: true, isRemovedFromProgram: false,
  }],
};
const read = () => GET(new Request('http://localhost/checkpoints') as never, { params: Promise.resolve({ memberId: member.id }) });
const override = () => POST(new Request('http://localhost/checkpoints', {
  method: 'POST', body: JSON.stringify({ programSlug, decision: 'passed', checkpointKey }),
}) as never, { params: Promise.resolve({ id: member.id }) });

describe('staff Skill Mission scope after a transfer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    f.findFirst.mockResolvedValue(member);
    f.definition.mockReturnValue(mission!.definition);
    f.summary.mockResolvedValue({ passedCount: 0 });
  });

  it('does not display or override a mission from the previous organization', async () => {
    expect((await override()).status).toBe(400);
    expect(f.record).not.toHaveBeenCalled();
    expect(await (await read()).json()).toEqual({ summary: null });
    expect(f.summary).not.toHaveBeenCalled();
  });

  it('keeps the current assignment but discards foreign provider evidence', async () => {
    f.findFirst.mockResolvedValue({ ...member, courseEnrollments: [previous, current] });
    expect((await override()).status).toBe(200);
    expect(f.record).toHaveBeenCalledTimes(1);
    expect((await read()).status).toBe(200);
    expect(f.summary).toHaveBeenCalledWith(expect.objectContaining({
      programSlug, curriculumVersion, completedCourseSlugs: [], completedCourseraCourseIds: [],
    }));
  });
});
