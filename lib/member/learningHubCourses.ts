import { findCuratedCollection } from '@/lib/content/coursera/curatedCollections';
import { findLearningPathByCollection, learningPathProgramSlug } from '@/lib/content/coursera/learningPaths';
import { LEGACY_CURRICULUM_VERSION, normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';
import { canonicalizeProgramSlug } from '@/lib/content/programSlug';
import type { ProgramCourse } from '@/lib/content/programs';

// Read-only overlay for the combined path. Never substitute this for a syllabus
// in enrollment, launch, credit or certificate code.
const collectionId = '81uci';
const combinedProgram = learningPathProgramSlug(findLearningPathByCollection({ collectionId }));

export function learningHubCollection(programSlug: string, version: string, syllabus: readonly ProgramCourse[]) {
  if (version !== LEGACY_CURRICULUM_VERSION || canonicalizeProgramSlug(programSlug) !== combinedProgram) return null;
  const collection = findCuratedCollection(collectionId);
  if (!collection) return null;
  const assigned = new Map(syllabus.map(course => [normalizeCourseraCourseId(course.courseraCourseId), course]));
  const courses = new Map<string, ProgramCourse>();
  const providerOnlySlugs: string[] = [];
  for (const item of collection.courses) {
    const id = normalizeCourseraCourseId(item.courseId);
    if (!id || courses.has(id)) continue;
    const course = assigned.get(id);
    if (!course) providerOnlySlugs.push(item.slug);
    courses.set(id, course ?? {
      slug: item.slug, name: item.name, courseraCourseId: id, estimatedHours: item.durationHours ?? 0,
    });
  }
  return { collectionId, courses: [...courses.values()], providerOnlySlugs };
}
