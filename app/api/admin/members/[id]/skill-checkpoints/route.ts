import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { currentOrganizationEnrollments } from '@/lib/member/currentOrganizationEnrollments';
import { getUser } from '@/lib/auth/server';
import { isAdmin } from '@/lib/auth/roles';
import { prisma } from '@/lib/db/prisma';
import { getActorOrganizationId } from '@/lib/tenant/organization';
import { recordMissionResult, getMissionDefinitionForKey } from '@/lib/member/skillMissions';
import {
  buildSkillMissionEventKey,
  resolveSkillMissionAssignment,
  resolveSkillMissionForCurriculum,
} from '@/lib/member/skillMissionCurriculum';
import { programSlugsEquivalent } from '@/lib/content/programSlug';
import { withApiGuc } from '@/lib/db/withRequestGuc';
import { auditLog } from '@/lib/audit';
import { logAuditEvent } from '@/lib/audit/log';

const bodySchema = z.object({
  checkpointKey: z.string().min(1).max(200),
  decision: z.enum(['passed', 'needs_retry']),
  notes: z.string().max(4000).optional().nullable(),
  programSlug: z.string().min(1).max(160),
});

type Props = { params: Promise<{ id: string }> };

export const POST = withApiGuc(async (request: NextRequest, { params }: Props) => {
  try {
    const user = await getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (!(await isAdmin(user.id))) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

    const { id: memberId } = await params;
    const orgId = await getActorOrganizationId(user.id);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message ?? 'Invalid input' }, { status: 400 });
    }

    const member = await prisma.$transaction((tx) => tx.user.findFirst({
      where: { id: memberId, deletedAt: null, organizationId: orgId },
      select: {
        id: true,
        organizationId: true,
        enrolledProgram: true,
        courseEnrollments: {
          select: { organizationId: true, programSlug: true, curriculumVersion: true, isPrimary: true },
          orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
        },
      },
    }));
    if (!member) {
      return NextResponse.json({ error: 'Member not found' }, { status: 404 });
    }

    const { enrolledProgram, enrollments } = currentOrganizationEnrollments(member);
    const assignment = resolveSkillMissionAssignment({
      enrolledProgram,
      enrollments,
      requestedProgramSlug: parsed.data.programSlug,
    });
    if (!assignment || !programSlugsEquivalent(assignment.programSlug, parsed.data.programSlug)) {
      return NextResponse.json(
        { error: 'Checkpoint program does not match the member\'s active program.' },
        { status: 400 },
      );
    }

    // Validate the key against the catalog — rejects malformed keys and
    // keys whose program doesn't match the request.
    const missionDef = getMissionDefinitionForKey(parsed.data.checkpointKey);
    const resolvedMission = missionDef
      ? resolveSkillMissionForCurriculum({
          programSlug: assignment.programSlug,
          curriculumVersion: assignment.curriculumVersion,
          missionCourseSlug: missionDef.courseSlug,
        })
      : null;
    const expectedMissionKey = resolvedMission
      ? buildSkillMissionEventKey({
          programSlug: assignment.programSlug,
          curriculumVersion: assignment.curriculumVersion,
          missionCourseSlug: resolvedMission.definition.courseSlug,
        })
      : null;
    if (!resolvedMission || expectedMissionKey !== parsed.data.checkpointKey) {
      return NextResponse.json({ error: 'Unknown mission for this program.' }, { status: 400 });
    }

    await recordMissionResult({
      userId: memberId,
      programSlug: assignment.programSlug,
      curriculumVersion: assignment.curriculumVersion,
      courseSlug: resolvedMission.definition.courseSlug,
      assignedCourseSlug: resolvedMission.assignedCourseSlug,
      result: {
        verdict: parsed.data.decision,
        coachingNote: parsed.data.notes?.trim() || 'Admin override.',
        starStory: '',
        resumeBullet: '',
        skillsUnlocked: [],
      },
      aiToolResultId: null,
    });

    void auditLog({ actorUserId: user.id, action: 'admin_member_skill_checkpoint_recorded', targetType: 'User', targetId: memberId, metadata: { checkpointKey: parsed.data.checkpointKey, decision: parsed.data.decision } }).catch(() => {});
    logAuditEvent({ user: { id: user.id, role: 'admin' }, verb: 'updated', object: { type: 'SkillCheckpoint', id: memberId }, result: { success: true, extensions: { checkpointKey: parsed.data.checkpointKey, decision: parsed.data.decision } } }).catch(() => {});
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error('/api/admin/members/[id]/skill-checkpoints error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});
