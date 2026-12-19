import 'server-only';

import { prisma } from '@/lib/db/prisma';
import { getDiscoveredProgram } from '@/lib/content/programs';
import { normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';
import { isProgramLevelCourseraId } from '@/lib/content/coursera/learningPaths';
import { programSlugReadCandidates } from '@/lib/content/programSlug';
import { fetchLearnerProgressFromB4B } from '@/lib/coursera/learnerProgress';
import {
  courseraCourseIdReadCandidates,
  type ResolvedSkillMission,
} from '@/lib/member/skillMissionCurriculum';

const DEFAULT_B4B_TIMEOUT_MS = 1000;

function normalizeIds(ids: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of ids) {
    const id = normalizeCourseraCourseId(raw);
    if (!id || isProgramLevelCourseraId(id)) continue;
    out.add(id);
  }
  return [...out];
}

async function checkB4BCompletedWithTimeout(args: {
  userEmail: string;
  programSlug: string;
  courseIds: readonly string[];
  timeoutMs: number;
}): Promise<boolean> {
  const courseraProgramId = getDiscoveredProgram(args.programSlug)?.courseraProgramId;
  const targetIds = new Set(normalizeIds(args.courseIds));
  if (!courseraProgramId || targetIds.size === 0) return false;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const b4b = await Promise.race([
      fetchLearnerProgressFromB4B(args.userEmail, { programId: courseraProgramId }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), args.timeoutMs);
      }),
    ]);
    if (!b4b) return false;
    for (const [contentId, entry] of b4b.entries()) {
      if (targetIds.has(normalizeCourseraCourseId(contentId)) && entry.isCompleted === true) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Single authoritative gate for whether a learner has completed the course
 * behind a skill mission. Reconciles in order:
 *   1. `CourseProgress` (`status = COMPLETED`) by `unlockSlugs`
 *   2. `CourseProgress` (`status = COMPLETED`) by normalized `courseraCourseId`
 *   3. `CourseraCourseProgress` (`isCompleted = true`, not removed from program)
 *   4. Optional cached/best-effort B4B `enrollmentReports` lookup with strict timeout
 */
export async function isSkillMissionCourseUnlocked(args: {
  userId: string;
  programSlug: string;
  resolvedMission: Pick<ResolvedSkillMission, 'unlockSlugs' | 'unlockCourseraCourseIds'>;
  userEmail?: string | null;
  allowB4BFallback?: boolean;
  b4bTimeoutMs?: number;
}): Promise<boolean> {
  const programCandidates = programSlugReadCandidates(args.programSlug);
  const idCandidates = courseraCourseIdReadCandidates(args.resolvedMission.unlockCourseraCourseIds);

  // 1. Canonical CourseProgress by unlockSlugs (fast path, preserves existing query shape)
  const bySlug = await prisma.$transaction((tx) => tx.courseProgress.findFirst({
    where: {
      userId: args.userId,
      programSlug: { in: programCandidates },
      courseSlug: { in: args.resolvedMission.unlockSlugs },
      status: 'COMPLETED',
    },
    select: { id: true },
  }));
  if (bySlug) return true;

  // 2. Canonical CourseProgress by normalized provider courseId (handles legacy/reused slugs)
  if (idCandidates.length > 0) {
    const byCourseId = await prisma.$transaction((tx) => tx.courseProgress.findFirst({
      where: {
        userId: args.userId,
        programSlug: { in: programCandidates },
        courseId: { in: idCandidates },
        status: 'COMPLETED',
      },
      select: { id: true },
    }));
    if (byCourseId) return true;
  }

  // 3. Raw CourseraCourseProgress (catches synced Coursera completions not yet promoted to CourseProgress)
  const hasCourseraTable = typeof prisma.courseraCourseProgress?.findFirst === 'function';
  if (hasCourseraTable && (idCandidates.length > 0 || args.resolvedMission.unlockSlugs.length > 0)) {
    const orFilters: Array<Record<string, unknown>> = [];
    if (idCandidates.length > 0) {
      orFilters.push({ courseraCourseId: { in: idCandidates } });
    }
    if (args.resolvedMission.unlockSlugs.length > 0) {
      orFilters.push({ courseraCourseSlug: { in: args.resolvedMission.unlockSlugs } });
    }
    const rawCoursera = await prisma.$transaction((tx) =>
      typeof tx.courseraCourseProgress?.findFirst === 'function'
        ? tx.courseraCourseProgress.findFirst({
            where: {
              userId: args.userId,
              programSlug: { in: programCandidates },
              isCompleted: true,
              isRemovedFromProgram: false,
              OR: orFilters,
            },
            select: { id: true },
          })
        : Promise.resolve(null),
    );
    if (rawCoursera) return true;
  }

  // 4. Optional cached/best-effort B4B fallback with strict timeout (never blocks slow routes)
  if (args.allowB4BFallback && args.userEmail?.trim() && args.resolvedMission.unlockCourseraCourseIds.length > 0) {
    return checkB4BCompletedWithTimeout({
      userEmail: args.userEmail.trim(),
      programSlug: args.programSlug,
      courseIds: args.resolvedMission.unlockCourseraCourseIds,
      timeoutMs: args.b4bTimeoutMs ?? DEFAULT_B4B_TIMEOUT_MS,
    });
  }

  return false;
}
