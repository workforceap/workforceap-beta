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
 * Postgres `ORDER BY col DESC` is NULLS FIRST. Digital Literacy leftovers with
 * a null `lastActivityAt` would otherwise fill the take-window ahead of the
 * Coursera program the learner is actually in. Match admin Coursera reconcile.
 */
export const PROGRESS_BACKED_COURSE_PROGRESS_ORDER_BY = [
  { lastActivityAt: { sort: 'desc' as const, nulls: 'last' as const } },
  { completedAt: { sort: 'desc' as const, nulls: 'last' as const } },
  { lastUpdatedAt: 'desc' as const },
];

export const PROGRESS_BACKED_COURSERA_PROGRESS_ORDER_BY = [
  { lastActivityTime: { sort: 'desc' as const, nulls: 'last' as const } },
  { completionTime: { sort: 'desc' as const, nulls: 'last' as const } },
  { lastSyncedAt: 'desc' as const },
];

export const PROGRESS_BACKED_COURSE_PROGRESS_QUERY = {
  take: 5,
  orderBy: PROGRESS_BACKED_COURSE_PROGRESS_ORDER_BY,
  select: {
    programSlug: true,
    lastActivityAt: true,
    completedAt: true,
  },
};

export const PROGRESS_BACKED_COURSERA_PROGRESS_QUERY = {
  where: { isRemovedFromProgram: false },
  take: 5,
  orderBy: PROGRESS_BACKED_COURSERA_PROGRESS_ORDER_BY,
  select: {
    organizationId: true,
    programSlug: true,
    isRemovedFromProgram: true,
    lastActivityTime: true,
    completionTime: true,
  },
};

export type ProgressBackedCourseProgressRow = {
  programSlug: string;
  lastActivityAt?: Date | null;
  completedAt?: Date | null;
};

export type ProgressBackedCourseraProgressRow = {
  organizationId?: string | null;
  programSlug: string;
  isRemovedFromProgram?: boolean;
  lastActivityTime?: Date | null;
  completionTime?: Date | null;
};

function latestLearnerActivityMs(row: {
  lastActivityAt?: Date | null;
  completedAt?: Date | null;
  lastActivityTime?: Date | null;
  completionTime?: Date | null;
}): number | null {
  const stamps = [row.lastActivityAt, row.completedAt, row.lastActivityTime, row.completionTime];
  let latest: number | null = null;
  for (const stamp of stamps) {
    if (!(stamp instanceof Date) || Number.isNaN(stamp.getTime())) continue;
    const ms = stamp.getTime();
    if (latest === null || ms > latest) latest = ms;
  }
  return latest;
}

type CatalogProgramPick = {
  dated: { slug: string; ms: number } | null;
  undated: string | null;
};

function pickCatalogProgram(
  rows: readonly (ProgressBackedCourseProgressRow | ProgressBackedCourseraProgressRow)[],
  skip?: (row: ProgressBackedCourseraProgressRow) => boolean,
): CatalogProgramPick {
  let dated: { slug: string; ms: number } | null = null;
  let undated: string | null = null;
  for (const row of rows) {
    if (skip?.(row as ProgressBackedCourseraProgressRow)) continue;
    if (!row.programSlug?.trim()) continue;
    const canonical = canonicalizeProgramSlug(row.programSlug);
    if (!getProgramBySlug(canonical)) continue;
    const ms = latestLearnerActivityMs(row);
    if (ms !== null) {
      if (!dated || ms > dated.ms) dated = { slug: canonical, ms };
      continue;
    }
    if (!undated) undated = canonical;
  }
  return { dated, undated };
}

/**
 * Resolves a valid catalog program slug from synced CourseProgress or same-org
 * CourseraCourseProgress ONLY when the learner has no CourseEnrollment rows at
 * all (neither current-org nor foreign-org transfer history) and no legacy
 * `enrolledProgram`. Lets Coursera-synced learners practice Skill Missions on
 * the exact program `/dashboard/program` already renders for them while staff
 * finalizes their official CourseEnrollment record.
 *
 * Rank by learner activity (`lastActivityAt` / `completedAt` /
 * Coursera `lastActivityTime` / `completionTime`). Never treat Prisma
 * `@updatedAt` (`lastUpdatedAt` / `lastSyncedAt`) as activity. Undated leftover
 * rows (typical Digital Literacy imports) lose to any dated catalog program.
 */
export function resolveProgressBackedProgramSlug(
  user: {
    organizationId?: string | null;
    enrolledProgram?: string | null;
    courseEnrollments?: readonly { organizationId?: string | null; programSlug: string }[];
    courseProgress?: readonly ProgressBackedCourseProgressRow[];
    courseraCourseProgress?: readonly ProgressBackedCourseraProgressRow[];
  } | null | undefined,
): string | null {
  if (!user) return null;
  if ((user.courseEnrollments?.length ?? 0) > 0) return null;
  if (user.enrolledProgram?.trim()) return null;

  const local = pickCatalogProgram(user.courseProgress ?? []);
  const coursera = pickCatalogProgram(user.courseraCourseProgress ?? [], (row) => {
    if (row.isRemovedFromProgram) return true;
    if (user.organizationId && row.organizationId && row.organizationId !== user.organizationId) return true;
    return false;
  });

  if (local.dated && coursera.dated) {
    return local.dated.ms >= coursera.dated.ms ? local.dated.slug : coursera.dated.slug;
  }
  if (local.dated) return local.dated.slug;
  if (coursera.dated) return coursera.dated.slug;
  return local.undated ?? coursera.undated;
}
