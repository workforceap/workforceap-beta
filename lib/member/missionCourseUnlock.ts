import { normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';
import { COURSERA_LEARNING_PATHS, isProgramLevelCourseraId } from '@/lib/content/coursera/learningPaths';
import { programSlugsEquivalent } from '@/lib/content/programSlug';

/**
 * Mission catalog rows use invented slugs (`comptia-a-course-1`). Course
 * progress is stored under syllabus / Coursera slugs
 * (`packt-it-fundamentals-and-hardware-essentials-yqged`). Unlock when
 * either slug, or a title match, is in the completed set.
 */

export type MissionUnlockCourse = {
  slug: string;
  name: string;
};

export function normalizeCourseName(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\bw\//g, 'with ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function resolveMissionUnlockSlugs(args: {
  missionCourseSlug: string;
  missionCourseTitle: string;
  programCourses: readonly MissionUnlockCourse[];
}): string[] {
  const slugs = new Set<string>([args.missionCourseSlug]);
  const target = normalizeCourseName(args.missionCourseTitle);
  for (const course of args.programCourses) {
    if (course.slug === args.missionCourseSlug || normalizeCourseName(course.name) === target) {
      slugs.add(course.slug);
    }
  }
  return [...slugs];
}

export function isMissionCourseComplete(
  unlockSlugs: readonly string[],
  completedCourseSlugs: readonly string[],
): boolean {
  if (unlockSlugs.length === 0 || completedCourseSlugs.length === 0) return false;
  const completed = new Set(completedCourseSlugs);
  return unlockSlugs.some((slug) => completed.has(slug));
}

export type ProviderEvidence = {
  programSlug: string;
  courseraCourseId: string;
  collectionId?: string | null;
  isRemovedFromProgram: boolean;
  isCompleted: boolean;
};

/** Feed newest first, including removals and partial rows. A stale completion
 * from another linked email cannot supersede a newer provider record. */
export function latestProviderCourses<T extends ProviderEvidence>(programSlug: string, rows: readonly T[]) {
  const collections = COURSERA_LEARNING_PATHS.filter((path) =>
    path.programSlug && programSlugsEquivalent(path.programSlug, programSlug),
  ).map((path) => path.collectionId);
  const latest = new Map<string, T>();
  for (const row of rows) {
    if (!programSlugsEquivalent(row.programSlug, programSlug)) continue;
    if (row.collectionId && collections.length && !collections.includes(row.collectionId)) continue;
    const id = normalizeCourseraCourseId(row.courseraCourseId);
    if (!id || isProgramLevelCourseraId(id) || latest.has(id)) continue;
    latest.set(id, row);
  }
  return latest;
}

export const missionProgressSelect = {
  organizationId: true,
  courseProgress: {
    where: { status: 'COMPLETED' as const },
    select: { programSlug: true, courseSlug: true, courseId: true },
  },
  courseraCourseProgress: {
    orderBy: [{ lastSyncedAt: 'desc' as const }, { id: 'desc' as const }],
    select: {
      organizationId: true, programSlug: true, collectionId: true, courseraCourseId: true,
      isCompleted: true, isRemovedFromProgram: true,
    },
  },
};

/** Slug-only legacy credit is valid only when a provider ID is absent. */
export function missionCompletionEvidence(programSlug: string, user: {
  organizationId: string;
  courseProgress: readonly { courseSlug: string; courseId: string | null; programSlug: string }[];
  courseraCourseProgress: readonly (ProviderEvidence & { organizationId: string | null })[];
}) {
  const slugs = new Set<string>();
  const ids = new Set<string>();
  for (const row of user.courseProgress ?? []) {
    if (!programSlugsEquivalent(row.programSlug, programSlug)) continue;
    if (!row.courseId) slugs.add(row.courseSlug);
    else if (!isProgramLevelCourseraId(row.courseId)) ids.add(normalizeCourseraCourseId(row.courseId));
  }
  const scoped = user.courseraCourseProgress?.filter((row) =>
    user.organizationId && row.organizationId === user.organizationId,
  ) ?? [];
  for (const [id, row] of latestProviderCourses(programSlug, scoped)) {
    if (!row.isRemovedFromProgram && row.isCompleted) ids.add(id);
  }
  return { completedCourseSlugs: [...slugs], completedCourseraCourseIds: [...ids] };
}
