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

import { isSkillMissionCourseUnlocked, missionCompletionEvidenceWithLive } from '@/lib/member/skillMissionCompletion';

const PROGRAM = 'it-support-and-entry-level-cyber-security-certificate';
const CONTENT_ID = 'f6gZrWUIEe2piwrmyBNtEQ';
const OTHER_ID = 'PeAVvmUJEe2NnA4jep2fLw';

const row = (courseraCourseId: string, over: { isCompleted?: boolean; isRemovedFromProgram?: boolean } = {}) => ({
  programSlug: PROGRAM, collectionId: 'tEMYo', courseraCourseId,
  isCompleted: false, isRemovedFromProgram: false, ...over,
});
const live = (id: string, isCompleted = true) => new Map([[id, {
  contentId: id, contentType: 'Course' as const, collectionId: 'tEMYo',
  programId: 'TpIlAogTQ8-SJQKIE8PP9w', isCompleted, overallProgress: isCompleted ? 100 : 40, lastActivityAt: null,
}]]);
const unlocked = (ids: string[], allowB4BFallback = true) => isSkillMissionCourseUnlocked({
  userId: 'learner', organizationId: 'org', programSlug: PROGRAM,
  userEmail: 'learner@example.com', allowB4BFallback,
  resolvedMission: { unlockSlugs: ['foundations-of-cybersecurity'], unlockCourseraCourseIds: ids },
});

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

  it('still consults live B4B when the saved snapshot is incomplete', async () => {
    mocks.findMany.mockResolvedValueOnce([row(CONTENT_ID, { isCompleted: false })]);
    mocks.fetchLearnerProgressFromB4B.mockResolvedValueOnce(live(CONTENT_ID));
    expect(await unlocked([CONTENT_ID])).toBe(true);
    expect(mocks.fetchLearnerProgressFromB4B).toHaveBeenCalled();
  });

  it('stays locked when the newest snapshot is incomplete and live is incomplete too', async () => {
    mocks.findMany.mockResolvedValueOnce([row(CONTENT_ID, { isCompleted: false })]);
    mocks.fetchLearnerProgressFromB4B.mockResolvedValueOnce(live(CONTENT_ID, false));
    expect(await unlocked([CONTENT_ID])).toBe(false);
    expect(mocks.fetchLearnerProgressFromB4B).toHaveBeenCalledTimes(1);
  });

  it('stays locked without a live call when the newest snapshot is removed from the program', async () => {
    mocks.findMany.mockResolvedValueOnce([row(CONTENT_ID, { isRemovedFromProgram: true })]);
    mocks.fetchLearnerProgressFromB4B.mockResolvedValue(live(CONTENT_ID));
    expect(await unlocked([CONTENT_ID])).toBe(false);
    expect(mocks.fetchLearnerProgressFromB4B).not.toHaveBeenCalled();
  });

  it('a removed newest row beats an older completed row for the same course', async () => {
    mocks.findMany.mockResolvedValueOnce([
      row(CONTENT_ID, { isRemovedFromProgram: true }),
      row(CONTENT_ID, { isCompleted: true }),
    ]);
    mocks.fetchLearnerProgressFromB4B.mockResolvedValue(live(CONTENT_ID));
    expect(await unlocked([CONTENT_ID])).toBe(false);
    expect(mocks.fetchLearnerProgressFromB4B).not.toHaveBeenCalled();
  });

  it('asks live only about ids that were not removed', async () => {
    const snapshots = () => [
      row(CONTENT_ID, { isRemovedFromProgram: true }),
      row(OTHER_ID, { isCompleted: false }),
    ];
    mocks.findMany.mockResolvedValueOnce(snapshots());
    mocks.fetchLearnerProgressFromB4B.mockResolvedValueOnce(live(CONTENT_ID));
    expect(await unlocked([CONTENT_ID, OTHER_ID])).toBe(false);

    mocks.findMany.mockResolvedValueOnce(snapshots());
    mocks.fetchLearnerProgressFromB4B.mockResolvedValueOnce(live(OTHER_ID));
    expect(await unlocked([CONTENT_ID, OTHER_ID])).toBe(true);
  });

  it('does not call live Coursera when allowB4BFallback is false', async () => {
    mocks.findMany.mockResolvedValueOnce([row(CONTENT_ID, { isCompleted: false })]);
    mocks.fetchLearnerProgressFromB4B.mockResolvedValue(live(CONTENT_ID));
    expect(await unlocked([CONTENT_ID], false)).toBe(false);
    expect(mocks.fetchLearnerProgressFromB4B).not.toHaveBeenCalled();
  });

  describe('page helper missionCompletionEvidenceWithLive', () => {
    type PageUser = Parameters<typeof missionCompletionEvidenceWithLive>[0]['user'];
    const user = (rows: unknown[], organizationId: string | null = 'org'): PageUser => ({
      organizationId, courseProgress: [],
      courseraCourseProgress: rows.map((r) => ({ organizationId: 'org', ...(r as object) })),
    }) as unknown as PageUser;
    const page = (rows: unknown[], over: object = {}) => missionCompletionEvidenceWithLive({
      programSlug: PROGRAM, user: user(rows), userEmail: 'learner@example.com', curriculumVersion: 'legacy-v1', ...over,
    });

    it('agrees with the API gate: incomplete snapshot plus live complete', async () => {
      mocks.findMany.mockResolvedValueOnce([row(CONTENT_ID)]);
      mocks.fetchLearnerProgressFromB4B.mockResolvedValueOnce(live(CONTENT_ID));
      expect(await unlocked([CONTENT_ID])).toBe(true);
      mocks.fetchLearnerProgressFromB4B.mockResolvedValueOnce(live(CONTENT_ID));
      expect((await page([row(CONTENT_ID)])).completedCourseraCourseIds).toEqual([CONTENT_ID]);
      expect(mocks.fetchLearnerProgressFromB4B).toHaveBeenLastCalledWith('learner@example.com', {
        programId: 'TpIlAogTQ8-SJQKIE8PP9w', programSlug: PROGRAM,
      });
    });

    it('agrees with the API gate: newest snapshot removed stays locked', async () => {
      mocks.findMany.mockResolvedValueOnce([row(CONTENT_ID, { isRemovedFromProgram: true })]);
      expect(await unlocked([CONTENT_ID])).toBe(false);
      mocks.fetchLearnerProgressFromB4B.mockResolvedValueOnce(live(CONTENT_ID));
      expect((await page([row(CONTENT_ID, { isRemovedFromProgram: true })])).completedCourseraCourseIds).toEqual([]);
    });

    it('ignores another organization\'s snapshot rows', async () => {
      mocks.fetchLearnerProgressFromB4B.mockResolvedValueOnce(live(CONTENT_ID));
      const rows = [{ ...row(CONTENT_ID, { isRemovedFromProgram: true }), organizationId: 'other-org' }];
      expect((await page(rows)).completedCourseraCourseIds).toEqual([CONTENT_ID]);
    });

    it('returns saved evidence on live error or timeout', async () => {
      const saved = [row(OTHER_ID, { isCompleted: true })];
      mocks.fetchLearnerProgressFromB4B.mockRejectedValueOnce(new Error('down'));
      expect((await page(saved)).completedCourseraCourseIds).toEqual([OTHER_ID]);
      mocks.fetchLearnerProgressFromB4B.mockReturnValueOnce(new Promise(() => {}));
      expect((await page(saved, { b4bTimeoutMs: 5 })).completedCourseraCourseIds).toEqual([OTHER_ID]);
    });

    it('makes no live call in a read-only audit, without an email or without an organization', async () => {
      mocks.fetchLearnerProgressFromB4B.mockResolvedValue(live(CONTENT_ID));
      await page([row(CONTENT_ID)], { readOnlyAudit: true });
      await page([row(CONTENT_ID)], { userEmail: null });
      await page([row(CONTENT_ID)], { userEmail: '  ' });
      await missionCompletionEvidenceWithLive({
        programSlug: PROGRAM, user: user([row(CONTENT_ID)], null), userEmail: 'learner@example.com', curriculumVersion: 'legacy-v1',
      });
      expect(mocks.fetchLearnerProgressFromB4B).not.toHaveBeenCalled();
    });
  });
});
