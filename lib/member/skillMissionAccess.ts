import 'server-only';

import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/prisma';
import { getProgramBySlug } from '@/lib/content/programs';
import { programSlugReadCandidates } from '@/lib/content/programSlug';
import { getProgramCoursesForCurriculumVersion } from './curriculumAssignment';
import { buildLearningHubCourseProgress } from './learningHubCourseProgress';
import { isMissionCourseComplete } from './missionCourseUnlock';
import {
  buildSkillMissionEventKey, parseSkillMissionEventKey, resolveSkillMissionAssignment,
  resolveSkillMissionForCurriculum, type SkillMissionAssignment,
} from './skillMissionCurriculum';

export async function loadAssignedProgress(
  tx: Prisma.TransactionClient, userId: string, organizationId: string | null, assignment: SkillMissionAssignment,
) {
  const { programSlug, curriculumVersion } = assignment;
  const courses = getProgramCoursesForCurriculumVersion(getProgramBySlug(programSlug)!, curriculumVersion);
  const where = { userId, programSlug: { in: programSlugReadCandidates(programSlug) } };
  const courseProgress = await tx.courseProgress.findMany({
    where,
    select: { programSlug: true, courseSlug: true, courseId: true, status: true, percentComplete: true, scoreScaled: true },
  });
  const courseraProgress = organizationId ? await tx.courseraCourseProgress.findMany({
    where: { ...where, organizationId },
    orderBy: [{ lastSyncedAt: 'desc' }, { id: 'desc' }],
    select: {
      programSlug: true, collectionId: true, courseraCourseId: true, overallProgress: true,
      isCompleted: true, isRemovedFromProgram: true, courseGrade: true,
    },
  }) : [];
  return { courses, ...buildLearningHubCourseProgress({ ...assignment, courses, courseProgress, courseraProgress }) };
}

function loadMissionMember(tx: Prisma.TransactionClient, userId: string) {
  return tx.user.findUnique({
    where: { id: userId },
    select: {
      organizationId: true, enrolledProgram: true,
      courseEnrollments: {
        select: { programSlug: true, curriculumVersion: true, isPrimary: true },
        orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
      },
    },
  });
}

/** A dashboard preview or progress-only program is not an assignment. */
export function loadAssignedMissionProgress(userId: string, requestedProgramSlug: string) {
  return prisma.$transaction(async tx => {
    const user = await loadMissionMember(tx, userId);
    if (!user) return null;
    const assignment = resolveSkillMissionAssignment({
      enrolledProgram: user.enrolledProgram, enrollments: user.courseEnrollments,
      requestedProgramSlug,
    });
    if (!assignment) return null;
    const progress = await loadAssignedProgress(tx, userId, user.organizationId, assignment);
    return { ...assignment, completedCourseSlugs: progress.missionCompletedSlugs ?? [] };
  });
}

/** Both mutation routes re-read the signed-in learner's assignment and evidence before grading. */
export async function checkSkillMissionAccess(userId: string, courseSlug: string, missionKey: string) {
  const requested = parseSkillMissionEventKey(missionKey);
  if (!requested || requested.missionCourseSlug !== courseSlug) return { code: 'mission_not_found' } as const;
  return prisma.$transaction(async tx => {
    const user = await loadMissionMember(tx, userId);
    if (!user) return { code: 'not_enrolled' } as const;
    const assignment = resolveSkillMissionAssignment({
      enrolledProgram: user.enrolledProgram, enrollments: user.courseEnrollments,
      requestedProgramSlug: requested.programSlug,
    });
    if (!assignment) return { code: 'not_enrolled' } as const;
    const target = { ...assignment, missionCourseSlug: courseSlug };
    const resolvedMission = resolveSkillMissionForCurriculum(target);
    if (!resolvedMission || buildSkillMissionEventKey(target) !== missionKey) return { code: 'mission_not_found' } as const;
    const progress = await loadAssignedProgress(tx, userId, user.organizationId, assignment);
    if (!isMissionCourseComplete(resolvedMission.unlockSlugs, progress.missionCompletedSlugs ?? [])) {
      return { code: 'course_incomplete' } as const;
    }
    return { code: 'ok', ...assignment, resolvedMission } as const;
  });
}
