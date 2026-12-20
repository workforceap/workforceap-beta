import type { Prisma } from '@prisma/client';
import { SYSTEM_ONLY_MEMBER_EVENT_NAMES } from '@/lib/member/systemMemberEvents';

export function noRecentMemberOrTrainingActivityAnd(cutoff: Date): Prisma.UserWhereInput[] {
  return [
    { memberEvents: { none: recentCounselorOutreach() } },
    {
      memberEvents: {
        none: {
          createdAt: { gte: cutoff },
          // A pass/retry can come from staff. Defer these two event types to
          // the mandatory classifier, which checks the override metadata.
          eventName: { notIn: [...SYSTEM_ONLY_MEMBER_EVENT_NAMES, 'skill_mission_passed', 'skill_mission_needs_retry'] },
        },
      },
    },
    { OR: [{ lastLoginAt: null }, { lastLoginAt: { lt: cutoff } }] },
    { OR: [{ assessmentCompletedAt: null }, { assessmentCompletedAt: { lt: cutoff } }] },
    { aiToolResults: { none: { createdAt: { gte: cutoff } } } },
    {
      courseProgress: {
        none: {
          OR: [
            { lastActivityAt: { gte: cutoff } },
            { completedAt: { gte: cutoff } },
          ],
        },
      },
    },
    {
      courseraCourseProgress: {
        none: {
          OR: [
            { lastActivityTime: { gte: cutoff } },
            { completionTime: { gte: cutoff } },
          ],
        },
      },
    },
    {
      courseraBadgeProgress: {
        none: {
          OR: [
            { lastActivityTime: { gte: cutoff } },
            { badgeCompletionTime: { gte: cutoff } },
          ],
        },
      },
    },
  ];
}

export function recentCounselorOutreach() {
  return { entityType: 'hitl_outreach', createdAt: { gte: new Date(Date.now() - 7 * 86_400_000) } };
}
