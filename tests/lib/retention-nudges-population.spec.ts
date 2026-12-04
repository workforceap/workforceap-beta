import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The G5 retention nudges (check-in / come-back / stuck) are written for
 * learners who opted in to training reminders. The candidate read must carry
 * the shared member-only predicate and the reminders opt-in, like
 * inactive-nudge and inactivity-nudge already do.
 */

const mocks = vi.hoisted(() => ({ userFindMany: vi.fn() }));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: { findMany: mocks.userFindMany },
    memberNudgeLog: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({})) },
  },
}));
vi.mock('@/lib/member/atRiskScoring', () => ({
  buildMemberClassificationInput: vi.fn(),
  classifyMember: vi.fn(),
  loadPersistedAtRiskScores: vi.fn(),
  getRiskLevel: vi.fn(),
  THRESHOLDS: { CRITICAL: 75, HIGH: 50, MEDIUM: 25 },
}));
vi.mock('@/lib/email', () => ({
  getAtRiskDigestRecipients: vi.fn(() => []),
  sendCounselorAtRiskAlertEmail: vi.fn(),
  sendMemberCheckInEmail: vi.fn(),
  sendMemberComeBackEmail: vi.fn(),
  sendMemberStuckEmail: vi.fn(),
}));
vi.mock('@/lib/email/send', () => ({ isRecipientSkipReason: () => false }));

import { MEMBER_ONLY_WHERE } from '@/lib/admin/memberOnlyWhere';
import { runMemberRetentionNudges } from '@/lib/cron/at-risk-alerts';

const pacer = {
  run: vi.fn(async (fn: () => unknown) => fn()),
} as unknown as Parameters<typeof runMemberRetentionNudges>[0];

describe('runMemberRetentionNudges candidate population', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.userFindMany.mockResolvedValue([]);
  });

  it('reads only opted-in, non-deleted members', async () => {
    await runMemberRetentionNudges(pacer);

    const where = mocks.userFindMany.mock.calls[0]?.[0]?.where;
    expect(where).toMatchObject({
      deletedAt: null,
      notificationsReminders: true,
      ...MEMBER_ONLY_WHERE,
    });
    // The job-loss re-entry rule for placed members is unchanged.
    expect(where.OR).toEqual([
      { placementRecord: null },
      {
        placementRecord: {
          OR: [{ retentionStatus: 'separated' }, { retentionDecision: 'not_retained' }],
        },
      },
    ]);
  });
});
