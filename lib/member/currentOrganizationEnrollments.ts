import { getProgramBySlug } from '@/lib/content/programs';
import { canonicalizeProgramSlug, programSlugsEquivalent } from '@/lib/content/programSlug';

/** Nested Prisma relations are joined on user id, even after an org transfer.
 * Keep the distinction between a legacy-only account and foreign history. */
export function currentOrganizationEnrollments<T extends { organizationId: string; programSlug: string }>(
  user: { organizationId: string; enrolledProgram: string | null; courseEnrollments: readonly T[] } | null,
) {
  const history = user?.courseEnrollments ?? [];
  const enrollments = history.filter((row) => row.organizationId === user?.organizationId);
  const legacy = user?.enrolledProgram ?? null;
  const enrolledProgram = legacy && (history.length === 0 ||
    enrollments.some((row) => programSlugsEquivalent(row.programSlug, legacy))) ? legacy : null;
  return { enrollments, enrolledProgram, foreignOnly: history.length > 0 && enrollments.length === 0 };
}

/**
 * Resolves a valid catalog program slug from synced CourseProgress or same-org
 * CourseraCourseProgress ONLY when the learner has no CourseEnrollment rows at
 * all (neither current-org nor foreign-org transfer history) and no legacy
 * `enrolledProgram`. Lets Coursera-synced learners practice Skill Missions on
 * the exact program `/dashboard/program` already renders for them while staff
 * finalizes their official CourseEnrollment record.
 */
export function resolveProgressBackedProgramSlug(
  user: {
    organizationId?: string | null;
    enrolledProgram?: string | null;
    courseEnrollments?: readonly { organizationId?: string | null; programSlug: string }[];
    courseProgress?: readonly { programSlug: string }[];
    courseraCourseProgress?: readonly {
      organizationId?: string | null;
      programSlug: string;
      isRemovedFromProgram?: boolean;
    }[];
  } | null | undefined,
): string | null {
  if (!user) return null;
  if ((user.courseEnrollments?.length ?? 0) > 0) return null;
  if (user.enrolledProgram?.trim()) return null;

  for (const row of user.courseProgress ?? []) {
    if (!row.programSlug?.trim()) continue;
    const canonical = canonicalizeProgramSlug(row.programSlug);
    if (getProgramBySlug(canonical)) return canonical;
  }

  for (const row of user.courseraCourseProgress ?? []) {
    if (row.isRemovedFromProgram) continue;
    if (user.organizationId && row.organizationId && row.organizationId !== user.organizationId) continue;
    if (!row.programSlug?.trim()) continue;
    const canonical = canonicalizeProgramSlug(row.programSlug);
    if (getProgramBySlug(canonical)) return canonical;
  }

  return null;
}
