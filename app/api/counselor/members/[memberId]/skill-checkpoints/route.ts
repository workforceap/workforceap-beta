import { NextRequest, NextResponse } from 'next/server';
import { currentOrganizationEnrollments } from '@/lib/member/currentOrganizationEnrollments';
import { getUser } from '@/lib/auth/server';
import { isAdmin, isCounselor } from '@/lib/auth/roles';
import { prisma } from '@/lib/db/prisma';
import { crossTenantOK } from '@/lib/tenant/withTenantScope';
import { withApiGuc } from '@/lib/db/withRequestGuc';
import { assertStaffCanAccessMemberRecord } from '@/lib/counselor/staffMemberAccess';
import { loadSkillMissionSummary } from '@/lib/member/skillMissions';
import { resolveSkillMissionAssignment } from '@/lib/member/skillMissionCurriculum';
import { missionCompletionEvidence, missionProgressSelect } from '@/lib/member/missionCourseUnlock';

type Props = { params: Promise<{ memberId: string }> };

/**
 * Read-only Skill Missions checkpoint summary for counselors (scoped to their
 * active caseload via assertStaffCanAccessMemberRecord) and org admins.
 */
export const GET = withApiGuc(async (_request: NextRequest, { params }: Props) => {
  try {
    const user = await getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!(await isCounselor(user.id)) && !(await isAdmin(user.id))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { memberId } = await params;
    if (!(await assertStaffCanAccessMemberRecord(user.id, memberId))) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }

    // Access already verified by assertStaffCanAccessMemberRecord above.
    const member = await crossTenantOK(() => prisma.$transaction((tx) => tx.user.findFirst({
      where: { id: memberId, deletedAt: null },
      select: {
        id: true,
        enrolledProgram: true,
        courseEnrollments: {
          select: { organizationId: true, programSlug: true, curriculumVersion: true, isPrimary: true },
          orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
        },
        ...missionProgressSelect,
      },
    })));
    if (!member) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }

    const { enrolledProgram, enrollments } = currentOrganizationEnrollments(member);
    const assignment = resolveSkillMissionAssignment({ enrolledProgram, enrollments });
    if (!assignment) {
      return NextResponse.json({ summary: null });
    }

    const summary = await loadSkillMissionSummary({
      userId: member.id,
      programSlug: assignment.programSlug,
      curriculumVersion: assignment.curriculumVersion,
      ...missionCompletionEvidence(assignment.programSlug, member),
    });

    return NextResponse.json({ summary });
  } catch (err) {
    console.error('[counselor/members/skill-checkpoints] GET error:', err instanceof Error ? err.message : err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});
