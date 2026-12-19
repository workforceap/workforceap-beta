import type { CourseProgressStatus } from '@prisma/client';
import type { ProgramCourse } from '@/lib/content/programs';
import { programSlugsEquivalent } from '@/lib/content/programSlug';
import { normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';
import { isProgramLevelCourseraId } from '@/lib/content/coursera/learningPaths';
import { parseCourseGradeString, scoreScaledToDisplayPercent } from '@/lib/coursera/courseGradeDisplay';
import { reconcileProgramProgress } from '@/lib/coursera/progressReconciliation';
import { learningHubCollection } from '@/lib/member/learningHubCourses';
import { resolveSkillMissionsForCurriculum } from '@/lib/member/skillMissionCurriculum';

type StoredCourseProgress = {
  programSlug: string;
  courseSlug: string;
  courseId: string | null;
  status: CourseProgressStatus;
  percentComplete: number;
  scoreScaled: number | null;
};

type StoredCourseraProgress = {
  programSlug: string;
  collectionId?: string | null;
  courseraCourseId: string;
  overallProgress: unknown;
  isCompleted: boolean;
  isRemovedFromProgram: boolean;
  courseGrade: string | null;
};

export type LearningHubCourseProgress = {
  status: CourseProgressStatus;
  percentComplete: number;
  gradePercent: number | null;
};

export type LearningHubProviderPath = {
  courses: ProgramCourse[];
  providerOnlySlugs: string[];
  missingSlugs: string[];
  percent: number | null;
};

/** Read persisted facts against the courses from the member's pinned curriculum. */
export function buildLearningHubCourseProgress(args: {
  programSlug: string | null;
  curriculumVersion?: string;
  courses: readonly ProgramCourse[];
  courseProgress: readonly StoredCourseProgress[];
  courseraProgress: readonly StoredCourseraProgress[];
}): {
  progressBySlug: Record<string, LearningHubCourseProgress>;
  completedSlugs: string[];
  enrolledCourseraCourseIds: string[];
  providerPath?: LearningHubProviderPath;
  missionCompletedSlugs?: string[];
} {
  const progressBySlug: Record<string, LearningHubCourseProgress> = {};
  if (!args.programSlug) return { progressBySlug, completedSlugs: [], enrolledCourseraCourseIds: [] };
  const { programSlug, curriculumVersion } = args;
  const collection = curriculumVersion ? learningHubCollection(programSlug, curriculumVersion, args.courses) : null;
  const courses = collection?.courses ?? args.courses;
  const coursesBySlug = new Map(courses.map((course) => [course.slug, course]));
  const coursesById = new Map(courses.filter((course) => course.courseraCourseId)
    .map((course) => [normalizeCourseraCourseId(course.courseraCourseId), course]));
  const localRows = args.courseProgress.flatMap((row) => {
    if (!programSlugsEquivalent(row.programSlug, programSlug) || isProgramLevelCourseraId(row.courseId)) return [];
    const courseId = normalizeCourseraCourseId(row.courseId);
    // CourseProgress has no version column. A known provider id must belong
    // to this curriculum; a reused slug alone cannot credit a retired course.
    const course = row.courseId ? coursesById.get(courseId) : coursesBySlug.get(row.courseSlug);
    return course ? [{ ...row, courseSlug: course.slug }] : [];
  });
  // Newest first, including partial and removed snapshots. Filtering those
  // out before deduplication could resurrect an old completion.
  const seen = new Set<string>();
  const providerById = new Map<string, StoredCourseraProgress>();
  for (const row of args.courseraProgress) {
    if (!programSlugsEquivalent(row.programSlug, programSlug)) continue;
    if (collection && row.collectionId && row.collectionId !== collection.collectionId) continue;
    const courseId = normalizeCourseraCourseId(row.courseraCourseId);
    if (seen.has(courseId) || !coursesById.has(courseId) || isProgramLevelCourseraId(courseId)) continue;
    seen.add(courseId);
    if (!row.isRemovedFromProgram) providerById.set(courseId, row);
  }
  const providerFacts = new Map(courses.flatMap((course) => {
    const row = providerById.get(normalizeCourseraCourseId(course.courseraCourseId));
    return row && course.courseraCourseId
      ? [[course.courseraCourseId, { overallProgress: Number(row.overallProgress), isCompleted: row.isCompleted }] as const]
      : [];
  }));
  const reconciliation = reconcileProgramProgress({
    validatedCourses: courses,
    localRows,
    b4bProgress: providerFacts,
  });
  const missingSlugs: string[] = [];
  for (const row of reconciliation.rows) {
    const courseId = normalizeCourseraCourseId(row.courseraCourseId);
    const local = localRows.find((candidate) => candidate.courseSlug === row.courseSlug);
    if (row.b4bPercent === null && row.localStatus === null) missingSlugs.push(row.courseSlug);
    progressBySlug[row.courseSlug] = {
      status: row.displayCompleted ? 'COMPLETED'
        : row.localStatus === 'IN_PROGRESS' || row.displayPercent > 0 ? 'IN_PROGRESS' : 'NOT_STARTED',
      percentComplete: row.displayPercent,
      gradePercent: scoreScaledToDisplayPercent(local?.scoreScaled)
        ?? parseCourseGradeString(providerById.get(courseId)?.courseGrade),
    };
  }
  const completedSlugs = reconciliation.rows.filter(row => row.displayCompleted).map(row => row.courseSlug);
  // Preserve ID-less historic mission slugs without inventing provider course credit.
  const missionCompletedSlugs = new Set(completedSlugs);
  if (curriculumVersion) {
    const aliases = new Set(resolveSkillMissionsForCurriculum({ programSlug, curriculumVersion }).flatMap(m => m.unlockSlugs));
    for (const row of args.courseProgress) {
      if (row.status === 'COMPLETED' && !row.courseId && aliases.has(row.courseSlug)
        && programSlugsEquivalent(row.programSlug, programSlug)) missionCompletedSlugs.add(row.courseSlug);
    }
  }
  const started = reconciliation.rows.some(row => row.displayPercent > 0 || row.localStatus === 'IN_PROGRESS');
  return {
    progressBySlug,
    completedSlugs,
    missionCompletedSlugs: [...missionCompletedSlugs],
    enrolledCourseraCourseIds: courses.filter((course) =>
      providerById.has(normalizeCourseraCourseId(course.courseraCourseId)),
    ).map((course) => course.courseraCourseId!),
    providerPath: collection ? {
      courses: collection.courses, providerOnlySlugs: collection.providerOnlySlugs, missingSlugs,
      percent: missingSlugs.length === courses.length ? null : reconciliation.allComplete ? 100
        : Math.min(99, Math.max(started ? 1 : 0, reconciliation.programPercent)),
    } : undefined,
  };
}
