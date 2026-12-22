import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  currentOrganizationEnrollments,
  resolveProgressBackedProgramSlug,
} from '@/lib/member/currentOrganizationEnrollments';
import { getUser } from '@/lib/auth/server';
import { withApiGuc } from '@/lib/db/withRequestGuc';
import { prisma } from '@/lib/db/prisma';
import {
  buildSkillMissionEventKey,
  isCurriculumVersionMismatch,
  parseSkillMissionEventKey,
  resolveSkillMissionAssignment,
  resolveSkillMissionForCurriculum,
} from '@/lib/member/skillMissionCurriculum';
import { isSkillMissionCourseUnlocked } from '@/lib/member/skillMissionCompletion';
import type { MissionEvalErrorCode } from '@/lib/ai/skillMissionEval';

/* Grades a single quiz answer so the mission modal can show instant
   feedback without correctIndex/explanation ever shipping in the page
   payload. No LLM involved — cheap, but still auth + enrollment gated.
   Revealing the explanation (and implicitly the right answer) AFTER the
   student commits to an answer is the intended learning UX. */

const bodySchema = z.object({
  missionKey: z.string().min(1).max(300),
  questionIndex: z.number().int().min(0).max(2),
  selectedIndex: z.number().int().min(0).max(3),
});

function fail(error: string, status: number, code?: MissionEvalErrorCode) {
  return NextResponse.json({ ok: false, error, ...(code ? { code } : {}) }, { status });
}

export const POST = withApiGuc(
  async (
    request: NextRequest,
    context: { params: Promise<{ courseSlug: string }> }
  ) => {
    try {
      const user = await getUser();
      if (!user) return fail('Unauthorized', 401, 'unauthorized');

      let rawBody: unknown;
      try {
        rawBody = await request.json();
      } catch {
        return fail('Invalid JSON', 400, 'invalid_request');
      }
      const parsed = bodySchema.safeParse(rawBody);
      if (!parsed.success) {
        return fail(parsed.error.errors[0]?.message ?? 'Validation failed', 400, 'invalid_request');
      }

      const { courseSlug } = await context.params;
      const requestedMission = parseSkillMissionEventKey(parsed.data.missionKey);
      if (!requestedMission) {
        return fail('Mission not found', 404, 'mission_not_found');
      }

      const dbUser = await prisma.$transaction((tx) => tx.user.findUnique({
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
      }));
      const { enrolledProgram, enrollments } = currentOrganizationEnrollments(dbUser);
      const assignment = resolveSkillMissionAssignment({
        enrolledProgram,
        enrollments,
        requestedProgramSlug: requestedMission.programSlug,
        progressProgramSlug: resolveProgressBackedProgramSlug(dbUser),
      });
      if (!assignment) {
        return fail('You must be enrolled in a program to attempt skill missions.', 403, 'not_enrolled');
      }

      if (isCurriculumVersionMismatch({ requested: requestedMission, assignment, routeCourseSlug: courseSlug })) {
        return fail(
          'Your program curriculum was updated. Reload this page to continue with the latest mission.',
          409,
          'curriculum_version_mismatch',
        );
      }

      const resolvedMission = resolveSkillMissionForCurriculum({
        programSlug: assignment.programSlug,
        curriculumVersion: assignment.curriculumVersion,
        missionCourseSlug: courseSlug,
      });
      const expectedMissionKey = resolvedMission
        ? buildSkillMissionEventKey({
            programSlug: assignment.programSlug,
            curriculumVersion: assignment.curriculumVersion,
            missionCourseSlug: resolvedMission.definition.courseSlug,
          })
        : null;
      if (!resolvedMission || expectedMissionKey !== parsed.data.missionKey) {
        return fail('Mission not found', 404, 'mission_not_found');
      }
      const missionDef = resolvedMission.definition;

      const unlocked = await isSkillMissionCourseUnlocked({
        userId: user.id,
        programSlug: assignment.programSlug,
        resolvedMission,
        organizationId: dbUser?.organizationId ?? null,
        userEmail: user.email ?? null,
        allowB4BFallback: true,
        b4bTimeoutMs: 800,
      });
      if (!unlocked) {
        return fail(
          'You must complete this course before checking its mission quiz.',
          403,
          'course_incomplete',
        );
      }

      const question = missionDef.quizQuestions[parsed.data.questionIndex];
      if (!question) {
        return fail('Question not found', 404, 'mission_not_found');
      }

      return NextResponse.json({
        correct: question.correctIndex === parsed.data.selectedIndex,
        correctIndex: question.correctIndex,
        explanation: question.explanation,
      });
    } catch (err) {
      console.error('[skill-missions/quiz-check] error:', err instanceof Error ? err.message : err);
      return fail('Something went wrong on our side. Your answer was not checked. Please try again.', 500, 'server_error');
    }
  }
);
