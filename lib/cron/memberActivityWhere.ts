import type { Prisma } from '@prisma/client';

export function noRecentMemberOrTrainingActivityAnd(cutoff: Date): Prisma.UserWhereInput[] {
  return [
    { memberEvents: { none: { createdAt: { gte: cutoff } } } },
    { OR: [{ lastLoginAt: null }, { lastLoginAt: { lt: cutoff } }] },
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
  ];
}
