import { programSlugsEquivalent } from '@/lib/content/programSlug';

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
