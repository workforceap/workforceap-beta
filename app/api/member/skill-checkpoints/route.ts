import { NextRequest, NextResponse } from 'next/server';
import {
  currentOrganizationEnrollments,
  resolveProgressBackedProgramSlug,
} from '@/lib/member/currentOrganizationEnrollments';
import { getUser } from '@/lib/auth/server';
import { ensureUserInDb } from '@/lib/auth/ensureUser';
import { trackEvent } from '@/lib/events/track';
import { captureApiError } from '@/lib/observability/captureApiError';
import { getCheckpointById, getPackByProgram } from '@/lib/content/checkpoints';
import { crossTenantOK } from '@/lib/tenant/withTenantScope';
import { prisma } from '@/lib/db/prisma';
import { getProgramBySlug } from '@/lib/content/programs';
import { programSlugsEquivalent } from '@/lib/content/programSlug';
import { getProgramCoursesForCurriculumVersion } from '@/lib/member/curriculumAssignment';
import { resolveSkillMissionAssignment, resolveSkillMissionForCurriculum } from '@/lib/member/skillMissionCurriculum';
import { isSkillMissionCourseUnlocked } from '@/lib/member/skillMissionCompletion';
import { normalizeCourseName } from '@/lib/member/missionCourseUnlock';
import { normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';
import { z } from 'zod';

import { withApiGuc } from '@/lib/db/withRequestGuc';

const bodySchema = z.object({
  checkpointId: z.string().min(1),
  programSlug: z.string().min(1),
  courseSlug: z.string().min(1),
  passed: z.boolean(),
});

async function _POST(request: NextRequest) {
  try {
    const user = await getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0]?.message ?? 'Validation failed' }, { status: 400 });
    }

    const { checkpointId, programSlug, courseSlug, passed } = parsed.data;

    const checkpoint = getCheckpointById(checkpointId);
    if (!checkpoint) {
      return NextResponse.json({ error: 'Checkpoint not found' }, { status: 400 });
    }
    if (!programSlugsEquivalent(checkpoint.programSlug, programSlug)) {
      return NextResponse.json({ error: 'Checkpoint does not belong to this program' }, { status: 403 });
    }

    if (courseSlug !== checkpoint.courseSlug) {
      return NextResponse.json({ error: 'Checkpoint does not belong to this course' }, { status: 403 });
    }

    // Own-user PK lookup scoped to authenticated user.id.
    const dbUser = await crossTenantOK(() => prisma.$transaction((tx) => tx.user.findUnique({
      where: { id: user.id },
      select: {
        organizationId: true,
        enrolledProgram: true,
        courseEnrollments: {
          select: { organizationId: true, programSlug: true, curriculumVersion: true, isPrimary: true },
          orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
        },
        courseProgress: {
          take: 5,
          orderBy: [{ lastActivityAt: 'desc' }, { lastUpdatedAt: 'desc' }],
          select: { programSlug: true },
        },
        courseraCourseProgress: {
          where: { isRemovedFromProgram: false },
          take: 5,
          orderBy: [{ lastActivityTime: 'desc' }, { lastSyncedAt: 'desc' }],
          select: { organizationId: true, programSlug: true, isRemovedFromProgram: true },
        },
      },
    })));
    const { enrolledProgram, enrollments } = currentOrganizationEnrollments(dbUser);
    const assignment = resolveSkillMissionAssignment({
      enrolledProgram,
      enrollments,
      requestedProgramSlug: checkpoint.programSlug,
      progressProgramSlug: resolveProgressBackedProgramSlug(dbUser),
    });
    if (!assignment) {
      return NextResponse.json(
        { error: 'You must be enrolled in this program to record checkpoints.' },
        { status: 403 },
      );
    }

    const program = getProgramBySlug(assignment.programSlug);
    const assignedCourses = program
      ? getProgramCoursesForCurriculumVersion(program, assignment.curriculumVersion)
      : [];
    const mission = resolveSkillMissionForCurriculum({
      ...assignment, missionCourseSlug: checkpoint.courseSlug,
    });
    const checkpointSet = getPackByProgram(checkpoint.programSlug)?.courses.find(
      (course) => course.courseSlug === checkpoint.courseSlug,
    );
    const matches = assignedCourses.filter((course) =>
      course.slug === checkpoint.courseSlug
      || (checkpointSet && normalizeCourseName(course.name) === normalizeCourseName(checkpointSet.courseName)),
    );
    const matchedCourse = matches.length === 1 ? matches[0] : null;
    if (!mission && !matchedCourse) {
      return NextResponse.json({ error: 'Checkpoint is not in the assigned curriculum' }, { status: 403 });
    }
    const evidence = mission ?? {
      unlockSlugs: [matchedCourse!.slug],
      unlockCourseraCourseIds: matchedCourse?.courseraCourseId
        ? [normalizeCourseraCourseId(matchedCourse.courseraCourseId)] : [],
    };
    const unlocked = await isSkillMissionCourseUnlocked({
      userId: user.id,
      programSlug: assignment.programSlug,
      organizationId: dbUser?.organizationId ?? null,
      resolvedMission: evidence,
      userEmail: user.email ?? null,
      allowB4BFallback: true,
      b4bTimeoutMs: 800,
    });
    if (!unlocked) {
      return NextResponse.json(
        { error: 'You must complete this course before recording its checkpoint.' },
        { status: 403 },
      );
    }

    try {
      await ensureUserInDb(user);
      await trackEvent({
        userId: user.id,
        eventName: 'skill_checkpoint_completed',
        entityType: 'skill_checkpoint',
        entityId: checkpointId,
        metadata: {
          programSlug: assignment.programSlug,
          courseSlug: mission?.assignedCourseSlug ?? matchedCourse!.slug,
          passed,
          demonstratedSkill: checkpoint.demonstratedSkill,
        },
        sourcePage: '/dashboard/ai-tools/skill-checkpoints',
      });

      return NextResponse.json({ ok: true });
    } catch (err) {
      captureApiError(err, { route: 'member/skill-checkpoints POST' });
      return NextResponse.json({ error: 'Failed to record checkpoint' }, { status: 500 });
    }
  } catch (error) {
    console.error('/member/skill-checkpoints:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
export const POST = withApiGuc(_POST);
