// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { isSkillMissionCourseUnlocked } from '@/lib/member/skillMissionCompletion';
import { fetchLearnerProgressFromB4B } from '@/lib/coursera/learnerProgress';

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: (read: (tx: unknown) => unknown) => read({
      courseProgress: { findFirst: async () => null },
      courseraCourseProgress: { findMany: async () => [] },
    }),
  },
}));
vi.mock('@/lib/coursera/learnerProgress', () => ({ fetchLearnerProgressFromB4B: vi.fn() }));

describe('live provider fallback for courses shared across tracks', () => {
  it.each([
    ['81uci', false], [undefined, false], ['unrecognized', false], ['tEMYo', true],
  ] as const)('honors the actual collection %s, not merely the provider umbrella', async (collectionId, expected) => {
    const contentId = 'f6gZrWUIEe2piwrmyBNtEQ';
    vi.mocked(fetchLearnerProgressFromB4B).mockResolvedValueOnce(new Map([[contentId, {
      contentId, contentType: 'Course' as const, collectionId,
      programId: 'TpIlAogTQ8-SJQKIE8PP9w', isCompleted: true, overallProgress: 100, lastActivityAt: null,
    }]]));
    expect(await isSkillMissionCourseUnlocked({
      userId: 'learner', organizationId: 'org', programSlug: 'it-support-and-entry-level-cyber-security-certificate',
      userEmail: 'learner@example.com', allowB4BFallback: true,
      resolvedMission: { unlockSlugs: ['foundations-of-cybersecurity'], unlockCourseraCourseIds: [contentId] },
    })).toBe(expected);
  });
});
