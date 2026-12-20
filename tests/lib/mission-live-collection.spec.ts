// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(async () => [] as unknown[]),
  fetchLearnerProgressFromB4B: vi.fn(),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: (read: (tx: unknown) => unknown) => read({
      courseProgress: { findFirst: async () => null },
      courseraCourseProgress: { findMany: mocks.findMany },
    }),
  },
}));
vi.mock('@/lib/coursera/learnerProgress', () => ({
  fetchLearnerProgressFromB4B: mocks.fetchLearnerProgressFromB4B,
}));

import { isSkillMissionCourseUnlocked } from '@/lib/member/skillMissionCompletion';

const PROGRAM = 'it-support-and-entry-level-cyber-security-certificate';
const CONTENT_ID = 'f6gZrWUIEe2piwrmyBNtEQ';

describe('live provider fallback for courses shared across tracks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findMany.mockResolvedValue([]);
  });

  it.each([
    ['81uci', false], [undefined, false], ['unrecognized', false], ['tEMYo', true],
  ] as const)('honors the actual collection %s, not merely the provider umbrella', async (collectionId, expected) => {
    mocks.fetchLearnerProgressFromB4B.mockResolvedValueOnce(new Map([[CONTENT_ID, {
      contentId: CONTENT_ID, contentType: 'Course' as const, collectionId,
      programId: 'TpIlAogTQ8-SJQKIE8PP9w', isCompleted: true, overallProgress: 100, lastActivityAt: null,
    }]]));
    expect(await isSkillMissionCourseUnlocked({
      userId: 'learner', organizationId: 'org', programSlug: PROGRAM,
      userEmail: 'learner@example.com', allowB4BFallback: true,
      resolvedMission: { unlockSlugs: ['foundations-of-cybersecurity'], unlockCourseraCourseIds: [CONTENT_ID] },
    })).toBe(expected);
  });

  it('still consults live B4B when last night\'s CourseraCourseProgress row is incomplete', async () => {
    mocks.findMany.mockResolvedValueOnce([{
      programSlug: PROGRAM,
      collectionId: 'tEMYo',
      courseraCourseId: CONTENT_ID,
      isCompleted: false,
      isRemovedFromProgram: false,
    }]);
    mocks.fetchLearnerProgressFromB4B.mockResolvedValueOnce(new Map([[CONTENT_ID, {
      contentId: CONTENT_ID, contentType: 'Course' as const, collectionId: 'tEMYo',
      programId: 'TpIlAogTQ8-SJQKIE8PP9w', isCompleted: true, overallProgress: 100, lastActivityAt: null,
    }]]));
    expect(await isSkillMissionCourseUnlocked({
      userId: 'learner', organizationId: 'org', programSlug: PROGRAM,
      userEmail: 'learner@example.com', allowB4BFallback: true,
      resolvedMission: { unlockSlugs: ['foundations-of-cybersecurity'], unlockCourseraCourseIds: [CONTENT_ID] },
    })).toBe(true);
    expect(mocks.fetchLearnerProgressFromB4B).toHaveBeenCalled();
  });
});
