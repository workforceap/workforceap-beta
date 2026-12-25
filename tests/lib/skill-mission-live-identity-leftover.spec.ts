// @vitest-environment node
/**
 * Skill Missions live leftover identity (#3066). Saved Coursera snapshots
 * currently still filter by caller userId and organizationId (pinned).
 * Live B4B currently still uses the passed email and is skipped without
 * an organization (pinned leftover). Collection/track stays in
 * mission-live-collection.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

const h = vi.hoisted(() => ({
  findFirst: vi.fn(),
  findMany: vi.fn(),
  fetchLearnerProgressFromB4B: vi.fn(),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: (read: (tx: unknown) => unknown) =>
      read({
        courseProgress: { findFirst: h.findFirst },
        courseraCourseProgress: { findMany: h.findMany },
      }),
  },
}));
vi.mock('@/lib/coursera/learnerProgress', () => ({
  fetchLearnerProgressFromB4B: h.fetchLearnerProgressFromB4B,
}));

import { isSkillMissionCourseUnlocked } from '@/lib/member/skillMissionCompletion';

const PROGRAM = 'it-support-and-entry-level-cyber-security-certificate';
const CONTENT_ID = 'f6gZrWUIEe2piwrmyBNtEQ';
const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';

describe('isSkillMissionCourseUnlocked leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.findFirst.mockResolvedValue(null);
    h.findMany.mockResolvedValue([]);
    h.fetchLearnerProgressFromB4B.mockResolvedValue(new Map([
      [CONTENT_ID, {
        contentId: CONTENT_ID,
        contentType: 'Course',
        collectionId: 'tEMYo',
        programId: 'TpIlAogTQ8-SJQKIE8PP9w',
        isCompleted: true,
        overallProgress: 100,
        lastActivityAt: null,
      }],
    ]));
  });

  it('currently still scopes saved Coursera snapshots to the caller id and org', async () => {
    await isSkillMissionCourseUnlocked({
      userId: USER_ID,
      organizationId: ORG_ID,
      programSlug: PROGRAM,
      userEmail: 'learner@example.test',
      allowB4BFallback: true,
      resolvedMission: {
        unlockSlugs: ['foundations-of-cybersecurity'],
        unlockCourseraCourseIds: [CONTENT_ID],
      },
    });
    expect(h.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: USER_ID }),
      }),
    );
    expect(h.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: USER_ID,
          organizationId: ORG_ID,
        }),
      }),
    );
  });

  it('currently still live-calls Coursera with the passed email', async () => {
    const unlocked = await isSkillMissionCourseUnlocked({
      userId: USER_ID,
      organizationId: ORG_ID,
      programSlug: PROGRAM,
      userEmail: 'learner@example.test',
      allowB4BFallback: true,
      resolvedMission: {
        unlockSlugs: ['foundations-of-cybersecurity'],
        unlockCourseraCourseIds: [CONTENT_ID],
      },
    });
    expect(unlocked).toBe(true);
    expect(h.fetchLearnerProgressFromB4B).toHaveBeenCalledWith('learner@example.test', {
      programId: 'TpIlAogTQ8-SJQKIE8PP9w',
      programSlug: PROGRAM,
    });
  });

  it('currently still skips live Coursera without an organization', async () => {
    const unlocked = await isSkillMissionCourseUnlocked({
      userId: USER_ID,
      organizationId: null,
      programSlug: PROGRAM,
      userEmail: 'learner@example.test',
      allowB4BFallback: true,
      resolvedMission: {
        unlockSlugs: ['foundations-of-cybersecurity'],
        unlockCourseraCourseIds: [CONTENT_ID],
      },
    });
    expect(unlocked).toBe(false);
    expect(h.findMany).not.toHaveBeenCalled();
    expect(h.fetchLearnerProgressFromB4B).not.toHaveBeenCalled();
  });
});
