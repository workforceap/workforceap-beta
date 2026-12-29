// @vitest-environment node
/**
 * GDPR member export leftover hours identity (#3067). Readings are loaded
 * by the caller's userId only. The dump currently still omits email and
 * organizationId from each hours row (pinned leftover: the table stores
 * none, so none can leak). Source-text stays in lib/member/exportData.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/prisma', () => {
  const delegates = new Map<string, Record<string, unknown>>();
  const prisma = new Proxy(
    {},
    {
      get(_target, model: string) {
        if (model === '$queryRaw') return vi.fn(async () => [{ present: false }]);
        if (!delegates.has(model)) {
          delegates.set(model, {
            findMany: vi.fn(async () => []),
            findUnique: vi.fn(async () => null),
            findFirst: vi.fn(async () => null),
          });
        }
        return delegates.get(model);
      },
    },
  );
  return { prisma };
});

import { buildMemberExport } from '@/lib/member/exportData';
import { prisma } from '@/lib/db/prisma';

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const member = {
  id: USER_ID,
  email: 'member@example.test',
  fullName: 'Pat Rivera',
  phone: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-02T00:00:00Z'),
  organization: { id: 'org-1', name: 'Org', slug: 'org' },
  userRoles: [],
  profile: null,
};

describe('buildMemberExport leftover Coursera hours identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.findUnique).mockResolvedValue(member as never);
  });

  it('loads readings for the caller id and currently omits email from the dump', async () => {
    vi.mocked(prisma.courseraLearningHoursSnapshot.findMany).mockResolvedValue([
      {
        id: 'snap-1',
        courseraCourseId: 'course-1',
        snapshotDate: new Date('2026-12-24T00:00:00Z'),
        learningHours: 2.5,
        source: 'b4b_gradebook_nightly',
        firstCapturedAt: new Date('2026-12-25T04:45:00Z'),
        lastCapturedAt: new Date('2026-12-25T04:45:00Z'),
      },
    ] as never);

    const exported = await buildMemberExport(USER_ID);

    expect(prisma.courseraLearningHoursSnapshot.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { userId: USER_ID },
      orderBy: [{ snapshotDate: 'asc' }, { courseraCourseId: 'asc' }],
    });
    expect(exported.courseraLearningHours).toEqual([
      {
        id: 'snap-1',
        courseraCourseId: 'course-1',
        snapshotDate: '2026-12-24',
        learningHours: 2.5,
        source: 'b4b_gradebook_nightly',
        firstCapturedAt: '2026-12-25T04:45:00.000Z',
        lastCapturedAt: '2026-12-25T04:45:00.000Z',
      },
    ]);
    expect(JSON.stringify(exported.courseraLearningHours)).not.toContain('@');
    expect(JSON.stringify(exported.courseraLearningHours)).not.toContain('organizationId');
    expect(JSON.stringify(exported.courseraLearningHours)).not.toContain(USER_ID);
  });
});
