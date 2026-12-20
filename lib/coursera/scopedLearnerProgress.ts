import { curatedCollectionsForCourse } from '@/lib/content/coursera/curatedCollections';
import { findLearningPathByCollection, isUmbrellaB4BProgramId } from '@/lib/content/coursera/learningPaths';
import { canonicalizeProgramSlug, programSlugsEquivalent } from '@/lib/content/programSlug';
import { normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';
import { DISCOVERED_COURSERA_PROGRAMS } from '@/lib/content/courseraDiscoveredCatalog';
import type { LearnerProgressByContent, LearnerProgressEntry } from './learnerProgress';

/** A shared B4B program id alone does not identify an assigned collection. */
export function matchesLearnerTrack(programSlug: string, row: LearnerProgressEntry): boolean {
  if (row.contentType !== 'Course') return false;
  const program = DISCOVERED_COURSERA_PROGRAMS[canonicalizeProgramSlug(programSlug)];
  if (row.collectionId || row.collectionName) {
    // Never fall back to a display name after an explicit collection id conflicts.
    const path = findLearningPathByCollection(row.collectionId ? { collectionId: row.collectionId } : row);
    if (!path?.programSlug || !programSlugsEquivalent(path.programSlug, programSlug)) return false;
  }
  if (!isUmbrellaB4BProgramId(row.programId)) {
    return !row.collectionId && !row.collectionName || program?.courseraProgramId === row.programId;
  }
  if (!program || program.courseraProgramId !== row.programId) return false;
  if (row.collectionId || row.collectionName) return true;
  const collections = curatedCollectionsForCourse(row.contentId);
  if (collections.length !== 1) return false;
  const assigned = findLearningPathByCollection({ collectionId: collections[0].collectionId });
  return Boolean(assigned?.programSlug && programSlugsEquivalent(assigned.programSlug, programSlug));
}

export function scopedLearnerProgress(programSlug: string, progress: LearnerProgressByContent): LearnerProgressByContent {
  const scoped: LearnerProgressByContent = new Map();
  scoped.coverage = progress.coverage;
  for (const [key, row] of progress) {
    if (matchesLearnerTrack(programSlug, row)) {
      scoped.set(normalizeCourseraCourseId(row.contentId || key), row);
    }
  }
  return scoped;
}

/** Only a course in the learner's catalog can confirm coverage for outreach. */
export function hasAssignedCourseEvidence(programSlug: string, progress: LearnerProgressByContent): boolean {
  const program = DISCOVERED_COURSERA_PROGRAMS[canonicalizeProgramSlug(programSlug)];
  if (!program?.courses?.length) return false;
  const ids = new Set(program.courses.map(course => normalizeCourseraCourseId(course.courseId)));
  return [...progress.values()].some(row => row.programId === program.courseraProgramId &&
    matchesLearnerTrack(programSlug, row) && ids.has(normalizeCourseraCourseId(row.contentId)));
}
