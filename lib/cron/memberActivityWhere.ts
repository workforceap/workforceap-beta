import type { Prisma } from '@prisma/client';
import { SYSTEM_ONLY_MEMBER_EVENT_NAMES } from '@/lib/member/systemMemberEvents';

export function noRecentMemberOrTrainingActivityAnd(cutoff: Date): Prisma.UserWhereInput[] {
  return [
    {
      memberEvents: {
        none: {
          createdAt: { gte: cutoff },
          eventName: { notIn: [...SYSTEM_ONLY_MEMBER_EVENT_NAMES] },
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
