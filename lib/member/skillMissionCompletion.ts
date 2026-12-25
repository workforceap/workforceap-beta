import { matchesLearnerTrack } from '@/lib/coursera/scopedLearnerProgress';
import 'server-only';

import { prisma } from '@/lib/db/prisma';
import { getDiscoveredProgram } from '@/lib/content/programs';
import { normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';
import { isProgramLevelCourseraId } from '@/lib/content/coursera/learningPaths';
import { programSlugReadCandidates } from '@/lib/content/programSlug';
import { latestProviderCourses } from '@/lib/member/missionCourseUnlock';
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
      fetchLearnerProgressFromB4B(args.userEmail, { programId: courseraProgramId, programSlug: args.programSlug }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), args.timeoutMs);
      }),
    ]);
    if (!b4b) return false;
    for (const [contentId, entry] of b4b.entries()) {
      if (matchesLearnerTrack(args.programSlug, entry) && entry.programId === courseraProgramId
          && targetIds.has(normalizeCourseraCourseId(contentId)) && entry.isCompleted === true) {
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
 *
 * Live Coursera data counts: an incomplete saved snapshot does not block step 4.
 * A course whose newest snapshot says it was removed from the program stays
 * locked and is never sent to the live check.
 */
export async function isSkillMissionCourseUnlocked(args: {
  userId: string;
  organizationId: string | null;
  programSlug: string;
  resolvedMission: Pick<ResolvedSkillMission, 'unlockSlugs' | 'unlockCourseraCourseIds'>;
  userEmail?: string | null;
  allowB4BFallback?: boolean;
  b4bTimeoutMs?: number;
}): Promise<boolean> {
  const programCandidates = programSlugReadCandidates(args.programSlug);
  const idCandidates = courseraCourseIdReadCandidates(normalizeIds(args.resolvedMission.unlockCourseraCourseIds));

  // A reused slug must not override a conflicting provider ID.
  const bySlug = await prisma.$transaction((tx) => tx.courseProgress.findFirst({
    where: {
      userId: args.userId,
      programSlug: { in: programCandidates },
      courseSlug: { in: args.resolvedMission.unlockSlugs },
      OR: [{ courseId: null }, { courseId: '' }],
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

  // Keep removals and partial rows in the read: the newest snapshot wins. A
  // removed newest row blocks that course; an incomplete one defers to live data.
  const removedIds = new Set<string>();
  if (args.organizationId && idCandidates.length > 0) {
    const raw = await prisma.$transaction((tx) => tx.courseraCourseProgress.findMany({
      where: {
        userId: args.userId,
        organizationId: args.organizationId,
        programSlug: { in: programCandidates },
        courseraCourseId: { in: idCandidates },
      },
      orderBy: [{ lastSyncedAt: 'desc' }, { id: 'desc' }],
      select: {
        programSlug: true, collectionId: true, courseraCourseId: true,
        isCompleted: true, isRemovedFromProgram: true,
      },
    }));
    const latest = latestProviderCourses(args.programSlug, raw);
    if ([...latest.values()].some((row) => row.isCompleted && !row.isRemovedFromProgram)) return true;
    for (const [id, row] of latest) {
      if (row.isRemovedFromProgram) removedIds.add(id);
    }
  }

  // 4. Optional cached/best-effort B4B fallback with strict timeout (never blocks slow routes)
  if (args.organizationId && args.allowB4BFallback && args.userEmail?.trim() && args.resolvedMission.unlockCourseraCourseIds.length > 0) {
    const liveIds = normalizeIds(args.resolvedMission.unlockCourseraCourseIds).filter((id) => !removedIds.has(id));
    if (liveIds.length === 0) return false;
    return checkB4BCompletedWithTimeout({
      userEmail: args.userEmail.trim(),
      programSlug: args.programSlug,
      courseIds: liveIds,
      timeoutMs: args.b4bTimeoutMs ?? DEFAULT_B4B_TIMEOUT_MS,
    });
  }

  return false;
}
