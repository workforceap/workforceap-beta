import {
  getSkillMissionDefinition,
  getSkillMissionDefinitionsForProgram,
  type SkillMissionDefinition,
} from '@/lib/content/skillMissionCatalog';
import { getProgramBySlug, getDiscoveredProgram, type ProgramCourse } from '@/lib/content/programs';
import { canonicalizeProgramSlug } from '@/lib/content/programSlug';
import {
  LEGACY_CURRICULUM_VERSION,
  normalizeCourseraCourseId,
} from '@/lib/content/programCurriculumManifest';
import {
  getProgramCoursesForCurriculumVersion,
  normalizeCurriculumVersion,
} from '@/lib/member/curriculumAssignment';
import { normalizeCourseName } from '@/lib/member/missionCourseUnlock';

type MissionCurriculumCourse = ProgramCourse & {
  legacyCourseSlugs?: readonly string[];
};

export type ResolvedSkillMission = {
  definition: SkillMissionDefinition;
  assignedCourseSlug: string;
  unlockSlugs: string[];
  /** Normalized Coursera course IDs that also unlock this mission (bare IDs). */
  unlockCourseraCourseIds: string[];
};

/** Expand normalized Coursera course IDs to both bare `<id>` and `Course~<id>` forms. */
export function courseraCourseIdReadCandidates(ids: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of ids) {
    const id = normalizeCourseraCourseId(raw);
    if (!id) continue;
    out.add(id);
    out.add(`Course~${id}`);
  }
  return [...out];
}

/** True when the client submitted a mission key for the same program/course under a stale curriculum version. */
export function isCurriculumVersionMismatch(args: {
  requested: { programSlug: string; curriculumVersion: string; missionCourseSlug: string };
  assignment: SkillMissionAssignment;
  routeCourseSlug: string;
}): boolean {
  return (
    canonicalizeProgramSlug(args.requested.programSlug) === canonicalizeProgramSlug(args.assignment.programSlug)
    && args.requested.missionCourseSlug === args.routeCourseSlug
    && args.requested.curriculumVersion !== args.assignment.curriculumVersion
  );
}

function findDiscoveredCourseMatch(
  programSlug: string,
  definition: SkillMissionDefinition,
  assignedCourse: MissionCurriculumCourse | null,
): { slug: string; courseId: string } | null {
  const discovered = getDiscoveredProgram(programSlug);
  if (!discovered?.courses?.length) return null;

  const targetSlugs = new Set<string>([definition.courseSlug]);
  if (assignedCourse) targetSlugs.add(assignedCourse.slug);
  const slugMatches = discovered.courses.filter((c) => targetSlugs.has(c.slug));
  if (slugMatches.length === 1 && slugMatches[0]?.courseId) {
    return { slug: slugMatches[0].slug, courseId: normalizeCourseraCourseId(slugMatches[0].courseId) };
  }

  const targetTitles = new Set<string>([normalizeCourseName(definition.courseTitle)]);
  if (assignedCourse) targetTitles.add(normalizeCourseName(assignedCourse.name));
  const titleMatches = discovered.courses.filter((c) => targetTitles.has(normalizeCourseName(c.name)));
  if (titleMatches.length === 1 && titleMatches[0]?.courseId) {
    return { slug: titleMatches[0].slug, courseId: normalizeCourseraCourseId(titleMatches[0].courseId) };
  }

  return null;
}

export type SkillMissionEnrollment = {
  programSlug: string;
  curriculumVersion: string | null | undefined;
  isPrimary: boolean;
};

export type SkillMissionAssignment = {
  programSlug: string;
  curriculumVersion: string;
};

function findAssignedCourse(
  definition: SkillMissionDefinition,
  courses: readonly MissionCurriculumCourse[],
  curriculumVersion: string,
): MissionCurriculumCourse | null {
  const directMatches = courses.filter((course) =>
    course.slug === definition.courseSlug
      || (course.legacyCourseSlugs ?? []).includes(definition.courseSlug),
  );
  if (directMatches.length === 1) return directMatches[0]!;
  if (directMatches.length > 1) return null;

  // The frozen IBM course is "Technical Support (IT) Case Studies and
  // Capstone" (Coursera slug technical-support-case-studies). Its existing
  // support-case mission used the earlier title "...Capstone Project".
  // This explicit legacy alias preserves the mission/event identity and
  // never changes enrollment versions or relies on course position.
  if (curriculumVersion === LEGACY_CURRICULUM_VERSION
      && definition.programSlug === 'it-support-professional-certificate-ibm'
      && definition.courseSlug === 'it-support-course-7') {
    return courses.find((course) => course.slug === 'technical-support-case-studies') ?? null;
  }

  const normalizedTitle = normalizeCourseName(definition.courseTitle);
  const titleMatches = courses.filter(
    (course) => normalizeCourseName(course.name) === normalizedTitle,
  );
  return titleMatches.length === 1 ? titleMatches[0]! : null;
}

/**
 * Resolve only missions that belong to the learner's immutable curriculum.
 * Unknown versions, unresolved programs, and ambiguous course matches return
 * no missions instead of falling back to the public/legacy course list.
 */
export function resolveSkillMissionsForCurriculum(args: {
  programSlug: string;
  curriculumVersion: string | null | undefined;
}): ResolvedSkillMission[] {
  const programSlug = canonicalizeProgramSlug(args.programSlug);
  const program = getProgramBySlug(programSlug);
  if (!program) return [];

  let courses: MissionCurriculumCourse[];
  let curriculumVersion: string;
  try {
    curriculumVersion = normalizeCurriculumVersion(args.curriculumVersion);
    courses = getProgramCoursesForCurriculumVersion(
      program,
      curriculumVersion,
    ) as MissionCurriculumCourse[];
  } catch {
    return [];
  }

  const resolved: ResolvedSkillMission[] = [];
  for (const definition of getSkillMissionDefinitionsForProgram(programSlug)) {
    const assignedCourse = findAssignedCourse(definition, courses, curriculumVersion);
    if (!assignedCourse) {
      if (curriculumVersion !== LEGACY_CURRICULUM_VERSION) continue;
      // Generic fallback for legacy-v1 missions whose course is in the
      // discovered Coursera catalog (exact slug or normalized title) even when
      // absent from the frozen syllabus snapshot.
      const discoveredMatch = findDiscoveredCourseMatch(programSlug, definition, null);
      const unlockSlugs = new Set<string>([definition.courseSlug]);
      const unlockCourseraCourseIds = new Set<string>();
      if (discoveredMatch) {
        unlockSlugs.add(discoveredMatch.slug);
        if (discoveredMatch.courseId) unlockCourseraCourseIds.add(discoveredMatch.courseId);
      }
      resolved.push({
        definition,
        assignedCourseSlug: discoveredMatch?.slug ?? definition.courseSlug,
        unlockSlugs: [...unlockSlugs],
        unlockCourseraCourseIds: [...unlockCourseraCourseIds],
      });
      continue;
    }

    const unlockSlugs = new Set<string>([
      assignedCourse.slug,
      ...(assignedCourse.legacyCourseSlugs ?? []),
    ]);
    const unlockCourseraCourseIds = new Set<string>();
    const normalizedCourseId = normalizeCourseraCourseId(assignedCourse.courseraCourseId);
    if (normalizedCourseId) unlockCourseraCourseIds.add(normalizedCourseId);

    if (curriculumVersion === LEGACY_CURRICULUM_VERSION) {
      unlockSlugs.add(definition.courseSlug);
      if (unlockCourseraCourseIds.size === 0) {
        const discoveredMatch = findDiscoveredCourseMatch(programSlug, definition, assignedCourse);
        if (discoveredMatch) {
          unlockSlugs.add(discoveredMatch.slug);
          if (discoveredMatch.courseId) unlockCourseraCourseIds.add(discoveredMatch.courseId);
        }
      }
    }
    resolved.push({
      definition,
      assignedCourseSlug: assignedCourse.slug,
      unlockSlugs: [...unlockSlugs],
      unlockCourseraCourseIds: [...unlockCourseraCourseIds],
    });
  }
  return resolved;
}

export function resolveSkillMissionForCurriculum(args: {
  programSlug: string;
  curriculumVersion: string | null | undefined;
  missionCourseSlug: string;
}): ResolvedSkillMission | null {
  return resolveSkillMissionsForCurriculum(args).find(
    ({ definition }) => definition.courseSlug === args.missionCourseSlug,
  ) ?? null;
}

export function buildSkillMissionEventKey(args: {
  programSlug: string;
  curriculumVersion: string | null | undefined;
  missionCourseSlug: string;
}): string {
  const programSlug = canonicalizeProgramSlug(args.programSlug);
  const curriculumVersion = normalizeCurriculumVersion(args.curriculumVersion);
  if (curriculumVersion === LEGACY_CURRICULUM_VERSION) {
    return `${programSlug}:mission:${args.missionCourseSlug}`;
  }
  return `${programSlug}:curriculum:${curriculumVersion}:mission:${args.missionCourseSlug}`;
}

export function parseSkillMissionEventKey(key: string): {
  programSlug: string;
  curriculumVersion: string;
  missionCourseSlug: string;
} | null {
  const marker = ':mission:';
  const markerIndex = key.indexOf(marker);
  if (markerIndex <= 0 || key.indexOf(marker, markerIndex + marker.length) !== -1) return null;

  const prefix = key.slice(0, markerIndex);
  const missionCourseSlug = key.slice(markerIndex + marker.length).trim();
  if (!missionCourseSlug) return null;

  const versionMarker = ':curriculum:';
  const versionIndex = prefix.indexOf(versionMarker);
  const rawProgramSlug = versionIndex >= 0 ? prefix.slice(0, versionIndex) : prefix;
  const rawVersion = versionIndex >= 0
    ? prefix.slice(versionIndex + versionMarker.length)
    : LEGACY_CURRICULUM_VERSION;
  if (!rawProgramSlug || !rawVersion) return null;

  try {
    return {
      programSlug: canonicalizeProgramSlug(rawProgramSlug),
      curriculumVersion: normalizeCurriculumVersion(rawVersion),
      missionCourseSlug,
    };
  } catch {
    return null;
  }
}

/** Resolve an assigned program, or the primary assignment when none is requested. */
export function resolveSkillMissionAssignment(args: {
  enrolledProgram: string | null | undefined;
  enrollments: readonly SkillMissionEnrollment[];
  requestedProgramSlug?: string | null;
  /** Optional Coursera/local progress-backed fallback when no enrollment row exists yet. */
  progressProgramSlug?: string | null;
}): SkillMissionAssignment | null {
  const canonicalLegacyProgram = args.enrolledProgram
    ? canonicalizeProgramSlug(args.enrolledProgram)
    : null;
  const canonicalProgressProgram =
    !canonicalLegacyProgram && args.enrollments.length === 0 && args.progressProgramSlug
      ? canonicalizeProgramSlug(args.progressProgramSlug)
      : null;
  const requestedProgramSlug = args.requestedProgramSlug
    ? canonicalizeProgramSlug(args.requestedProgramSlug)
    : null;
  if (requestedProgramSlug) {
    const requestedEnrollment = args.enrollments.find(
      (enrollment) => canonicalizeProgramSlug(enrollment.programSlug) === requestedProgramSlug,
    );
    if (requestedEnrollment) {
      if (!getProgramBySlug(requestedProgramSlug)) return null;
      try {
        return {
          programSlug: requestedProgramSlug,
          curriculumVersion: normalizeCurriculumVersion(requestedEnrollment.curriculumVersion),
        };
      } catch {
        return null;
      }
    }
    if (
      args.enrollments.length === 0
      && (canonicalLegacyProgram === requestedProgramSlug || canonicalProgressProgram === requestedProgramSlug)
      && getProgramBySlug(requestedProgramSlug)
    ) {
      return {
        programSlug: requestedProgramSlug,
        curriculumVersion: LEGACY_CURRICULUM_VERSION,
      };
    }
    return null;
  }

  const primaryEnrollment = args.enrollments.find((enrollment) => enrollment.isPrimary);
  const matchingLegacyEnrollment = canonicalLegacyProgram
    ? args.enrollments.find(
        (enrollment) => canonicalizeProgramSlug(enrollment.programSlug) === canonicalLegacyProgram,
      )
    : null;
  const enrollment = primaryEnrollment
    ?? matchingLegacyEnrollment
    ?? (args.enrollments.length === 1 ? args.enrollments[0]! : null);

  if (enrollment) {
    const programSlug = canonicalizeProgramSlug(enrollment.programSlug);
    if (!getProgramBySlug(programSlug)) return null;
    try {
      return {
        programSlug,
        curriculumVersion: normalizeCurriculumVersion(enrollment.curriculumVersion),
      };
    } catch {
      return null;
    }
  }

  const fallbackProgram = canonicalLegacyProgram ?? canonicalProgressProgram;
  if (!fallbackProgram || !getProgramBySlug(fallbackProgram)) return null;
  return {
    programSlug: fallbackProgram,
    curriculumVersion: LEGACY_CURRICULUM_VERSION,
  };
}

export function getMissionDefinitionForEventKey(key: string): SkillMissionDefinition | null {
  const parsed = parseSkillMissionEventKey(key);
  if (!parsed) return null;
  return getSkillMissionDefinition(parsed.programSlug, parsed.missionCourseSlug);
}
