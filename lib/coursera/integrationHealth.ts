import { curatedCollectionsForCourse } from '@/lib/content/coursera/curatedCollections';
import {
  findLearningPathByCollection,
  findLearningPathById,
  isProgramLevelCourseraId,
  learningPathProgramSlug,
} from '@/lib/content/coursera/learningPaths';
import {
  APPROVED_CURRICULUM_VERSION,
  getProgramCurriculumManifest,
  isExternalCurriculumTrackReady,
  normalizeCourseraCourseId,
} from '@/lib/content/programCurriculumManifest';
import { getDiscoveredProgram, getProgramBySlug } from '@/lib/content/programs';
import { canonicalizeProgramSlug } from '@/lib/content/programSlug';
import { getProgramCoursesForCurriculumVersion } from '@/lib/member/curriculumAssignment';
import { resolveTrainingProgressAssignment } from '@/lib/member/trainingProgress';
import { resolveCourseraProgramId } from './configCore';

export type HealthStatus = 'synced' | 'missing-assignment' | 'course-mismatch' | 'sync-failed' | 'unverified';

/** The caller scopes all data to one organization. Retain removals to detect conflicting records. */
export type HealthInput = {
  user: {
    id: string;
    email: string;
    fullName: string | null;
    enrolledProgram: string | null;
    courseraEnrollmentApproved: boolean;
    courseEnrollments: { programSlug: string; curriculumVersion: string; isPrimary: boolean }[];
    courseProgress: {
      programSlug: string; courseId: string | null; courseSlug: string; status: string;
      completedAt: Date | null; lastActivityAt: Date | null; startedAt: Date | null;
    }[];
    courseraCourseProgress: {
      courseraCourseId: string; programSlug: string; collectionId: string | null;
      lastActivityTime: Date | null; completionTime: Date | null; isCompleted: boolean;
      lastSyncedAt: Date; contractActive: boolean | null; isRemovedFromProgram: boolean;
    }[];
  };
  membership: { membershipState?: string; membershipProgramIds?: string[] } | null;
  reportEvidence?: 'confirmed' | 'conflict';
  identityConflict: boolean;
  coverage: 'complete' | 'partial' | 'failed' | 'unavailable';
  evidenceTruncated: boolean;
};

export type HealthRow = {
  userId: string;
  fullName: string | null;
  email: string;
  status: HealthStatus;
  reason: string;
  nextStep: string;
  program: string | null;
  completed: number;
  evidenceTruncated?: boolean;
  lastActivityAt: string | null;
  lastSyncedAt: string | null;
  membership: 'confirmed' | 'listed' | 'missing' | 'unknown' | 'conflict' | 'invited' | 'inactive';
  membershipSource?: 'roster' | 'report';
  assignment: 'assigned' | 'missing' | 'legacy';
  approved: boolean;
};

type Enrollment = HealthInput['user']['courseEnrollments'][number];

function isRollup(value: string | null | undefined) {
  // Generic ID normalization strips Specialization~; reject non-course namespaces first.
  const raw = value?.trim() ?? '';
  return (raw.includes('~') && !/^Course~[^~]+$/i.test(raw)) ||
    isProgramLevelCourseraId(normalizeCourseraCourseId(raw));
}

function courseKey(value: string | null | undefined) {
  if (isRollup(value)) return '';
  const id = normalizeCourseraCourseId(value);
  return !id || /^TODO_courseId_/i.test(id) ? '' : id;
}

function curriculum(enrollment: Enrollment) {
  const program = getProgramBySlug(enrollment.programSlug);
  if (!program) return null;
  const version = enrollment.curriculumVersion.trim();
  const manifest = getProgramCurriculumManifest(program.slug, version);
  if (!version || (version === APPROVED_CURRICULUM_VERSION && !manifest)) return null;
  const bySlug = new Map<string, string>();
  const discovered = getDiscoveredProgram(program);
  try {
    for (const course of getProgramCoursesForCurriculumVersion(program, version)) {
      if (course.kind === 'workforceap') continue;
      const id = courseKey(course.courseraCourseId ??
        discovered?.courses.find((c) => c.slug === course.slug)?.courseId);
      if (id) bySlug.set(course.slug.trim().toLowerCase(), id);
    }
  } catch {
    // A stored version not understood by this release is a review item, never a catalog fallback.
    return null;
  }
  return { program, bySlug, ids: new Set(bySlug.values()), track: manifest?.externalTrack };
}

function primaryEnrollment(user: HealthInput['user']) {
  const { courseEnrollments } = user;
  const primaries = courseEnrollments.filter((e) => e.isPrimary);
  const active = resolveTrainingProgressAssignment(user.enrolledProgram, courseEnrollments);
  return primaries.length === 1 ? primaries[0]
    : courseEnrollments.length === 1 && active.programSlug ? courseEnrollments[0] : null;
}

/** Only fetch supplemental evidence for a single, approved assignment. */
export function reportProgramId(input: HealthInput) {
  if (input.coverage !== 'complete' || input.identityConflict || input.evidenceTruncated ||
      !input.user.courseraEnrollmentApproved || !input.membership || input.membership.membershipState?.trim()) return null;
  const main = primaryEnrollment(input.user);
  const assigned = main && curriculum(main);
  if (!assigned?.ids.size || (assigned.track && !isExternalCurriculumTrackReady(assigned.track))) return null;
  const id = resolveCourseraProgramId(assigned.program.slug);
  return id && input.membership.membershipProgramIds?.includes(id) ? id : null;
}

function membershipFor(input: HealthInput, slug?: string): HealthRow['membership'] {
  if (input.identityConflict) return 'conflict';
  if (input.coverage !== 'complete') return 'unknown';
  if (!input.membership) return 'missing';
  const { membershipState, membershipProgramIds } = input.membership;
  if (!Array.isArray(membershipProgramIds)) return 'unknown';
  const expected = resolveCourseraProgramId(slug);
  if (!expected) return 'unknown';
  if (!membershipProgramIds.includes(expected)) return 'missing';
  const state = typeof membershipState === 'string' ? membershipState.trim().toUpperCase() : '';
  if (state === 'MEMBER' || state === 'ACTIVE') return 'confirmed';
  if (state === 'INVITED') return 'invited';
  if (['REMOVED', 'INACTIVE', 'SUSPENDED', 'EXPIRED'].includes(state)) return 'inactive';
  if (!state && slug && input.reportEvidence && reportProgramId(input) === expected) return input.reportEvidence;
  return 'listed';
}

function latest(values: (Date | null)[]): string | null {
  const timestamps = values.flatMap((date) => date ? [date.getTime()] : []).filter(Number.isFinite);
  return timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : null;
}

/** Advisory only: this verdict never grants access, credit, or permission to contact a learner. */
export function assessIntegrationHealth(input: HealthInput): HealthRow {
  const { user, coverage, evidenceTruncated } = input;
  const { courseEnrollments, courseProgress, courseraCourseProgress } = user;
  const main = primaryEnrollment(user);
  const assigned = main ? curriculum(main) : null;
  const legacy = !courseEnrollments.length && user.enrolledProgram?.trim();
  const assignment = courseEnrollments.length ? 'assigned' : legacy ? 'legacy' : 'missing';
  const slug = assigned?.program.slug;
  const membership = membershipFor(input, slug);
  const approved = user.courseraEnrollmentApproved;
  const completed = new Set<string>();
  const local = new Map<string, boolean>();
  const provider = new Map<string, boolean>();
  const providerStates = new Map<string, boolean | 'removed'>();
  let mismatchReason: string | null = null;
  let uncertain = false;

  for (const row of courseProgress) {
    const inProgram = canonicalizeProgramSlug(row.programSlug) === slug;
    const slugId = inProgram ? assigned?.bySlug.get(row.courseSlug.trim().toLowerCase()) : undefined;
    const id = courseKey(row.courseId || slugId);
    // A known course cannot be bound to another ID, even on an untouched row.
    if (slugId && row.courseId && id !== slugId) {
      mismatchReason = 'A WorkforceAP course and its Coursera ID refer to different courses.';
      continue;
    }
    if (isRollup(row.courseId)) continue;
    const done = row.status === 'COMPLETED';
    if (id && done) completed.add(id);
    if (!inProgram) continue;
    if (!done && row.completedAt) uncertain = true;
    if (!done && row.status !== 'IN_PROGRESS' && !row.lastActivityAt) continue;
    if (!id || !assigned?.ids.has(id)) {
      uncertain = true;
      continue;
    }
    if (local.has(id) && local.get(id) !== done) uncertain = true;
    local.set(id, done);
  }

  for (const row of courseraCourseProgress) {
    const id = courseKey(row.courseraCourseId);
    if (id && !row.isRemovedFromProgram && row.isCompleted) completed.add(id);
    if (!assigned) continue;
    if (!id && row.isRemovedFromProgram && learningPathProgramSlug(findLearningPathById(row.courseraCourseId)) === slug) {
      uncertain = true;
    }
    // Collection identity outranks the umbrella program or an inferred slug.
    // A shared ID without a path cannot corroborate a specific assignment.
    const path = row.collectionId?.trim();
    const sourceSlug = canonicalizeProgramSlug(row.programSlug);
    const pathSlug = learningPathProgramSlug(findLearningPathByCollection(row));
    if (assigned.track) {
      if (!path || path !== assigned.track.collectionId) {
        if (sourceSlug === slug) uncertain = true;
        continue;
      }
    } else if (path) {
      if (!pathSlug && sourceSlug === slug) uncertain = true;
      if (pathSlug !== slug) continue;
    } else {
      if (sourceSlug !== slug) continue;
      if (id && curatedCollectionsForCourse(id).length > 1) {
        uncertain = true;
        continue;
      }
    }
    // Even a row without timestamps can contradict a previous completion. Compare
    // every observation before deciding whether it counts as learning activity.
    if (id) {
      const state = row.isRemovedFromProgram ? 'removed' : row.isCompleted;
      if (providerStates.has(id) && providerStates.get(id) !== state) uncertain = true;
      providerStates.set(id, state);
    }
    if (row.isRemovedFromProgram) continue;
    if (row.contractActive === false || (!row.isCompleted && row.completionTime)) uncertain = true;
    if (!row.isCompleted && !row.lastActivityTime && !row.completionTime) continue;
    if (!id) {
      if (!isRollup(row.courseraCourseId)) uncertain = true;
      continue;
    }
    if (!assigned.ids.has(id)) {
      // Historical imports can carry a stale slug. Require an explicit path before flagging drift.
      if (path) mismatchReason = 'A course in this learning path is outside the assigned curriculum.';
      else uncertain = true;
      continue;
    }
    provider.set(id, row.isCompleted);
  }

  const lastActivityAt = latest([
    ...courseProgress.flatMap((r) => [r.lastActivityAt, r.completedAt, r.status !== 'NOT_STARTED' ? r.startedAt : null]),
    ...courseraCourseProgress.flatMap((r) => r.isRemovedFromProgram ? [] : [r.lastActivityTime, r.completionTime]),
  ]);
  const lastSyncedAt = latest(courseraCourseProgress.map((r) => r.lastSyncedAt));
  function result(status: HealthStatus, reason: string, nextStep: string): HealthRow {
    return {
      userId: user.id, fullName: user.fullName, email: user.email,
      status, reason, nextStep, approved, membership, assignment,
      ...(membership === 'confirmed' ? {
        membershipSource: input.membership?.membershipState?.trim() ? 'roster' as const : 'report' as const,
      } : {}),
      program: assigned?.program.title ?? getProgramBySlug(main?.programSlug || legacy || '')?.title ?? null,
      completed: completed.size, lastActivityAt, lastSyncedAt,
      ...(evidenceTruncated ? { evidenceTruncated: true } : {}),
    };
  }

  if (input.identityConflict) {
    return result('unverified', 'More than one identity could match.', 'Check the email mapping before linking records.');
  }
  if (assignment === 'missing' && (input.membership || lastActivityAt || completed.size || approved)) {
    return result('missing-assignment', 'No WorkforceAP program is assigned.', 'Verify the official roster and funding before assigning a program.');
  }
  if (coverage === 'failed') {
    return result('sync-failed', 'The Coursera roster check failed.', 'Retry the check. Saved progress is still shown.');
  }
  if (coverage !== 'complete' || evidenceTruncated) {
    return result('unverified', 'The check could not cover all records.', 'Verify the roster and full progress history.');
  }
  if (!assigned || !assigned.ids.size) {
    return result('unverified', legacy ? 'Only a legacy program reference exists.' : 'No single current curriculum could be verified.',
      'Confirm the primary program and curriculum version.');
  }
  if (assigned.track && !isExternalCurriculumTrackReady(assigned.track)) {
    return result('unverified', 'The assigned curriculum has no verified Coursera learning path.',
      'Verify the exact program version before comparing courses.');
  }
  if (mismatchReason) {
    return result('course-mismatch', mismatchReason,
      'Compare the course ID and curriculum version before granting credit.');
  }
  if (membership !== 'confirmed') {
    const reasons = {
      listed: 'Coursera lists the learner but active status is unverified.',
      missing: input.membership ? 'The expected program is missing from the roster entry.' : 'The learner was not found on the Coursera roster.',
      invited: 'The learner has an invitation but no confirmed membership.',
      inactive: 'Coursera reports an inactive membership.',
      conflict: 'Coursera membership records disagree.',
      unknown: 'Active membership in the expected Coursera program is not confirmed.',
    };
    return result('unverified', reasons[membership], 'Verify program membership on the official roster.');
  }
  if (!approved) {
    return result('unverified', 'No seat approval is recorded in WorkforceAP.', 'Verify the funded seat with the program owner.');
  }
  if (uncertain) {
    return result('unverified', 'Some course or contract records cannot be reconciled.',
      'Check the learning path, completion records and contract status.');
  }
  if (!provider.size || local.size !== provider.size || [...provider].some(([id, done]) => local.get(id) !== done)) {
    return result('unverified', 'Matching course progress is not confirmed.', 'Compare the local and imported course records.');
  }
  return result('synced', 'Membership and course progress agree with the assigned program.', 'No follow-up needed.');
}
