import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  assignMemberCounselor: vi.fn(async () => ({
    counselor: { id: 'c-1', userId: 'u-counselor' },
    thread: { id: 'thread-1' },
    previousCounselorUserId: null,
    previousCounselorName: null,
  })),
  createNotification: vi.fn(async () => ({})),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: (tx: unknown) => unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? arg(prisma) : arg;
    }),
    counselor: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
      count: vi.fn(async () => 0),
      update: vi.fn(async () => ({})),
    },
    counselorAssignment: {
      findFirst: vi.fn(async () => null),
      groupBy: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    partnerReferral: { findFirst: vi.fn(async () => null) },
    profile: { findUnique: vi.fn(async () => ({ role: 'member' })) },
    userRole: { findMany: vi.fn(async () => []) },
    user: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async () => ({ fullName: 'Ada Member', email: 'ada@example.org' })),
      findFirst: vi.fn(async () => ({ organizationId: 'org-1' })),
    },
    messageThread: { findUnique: vi.fn(async () => null) },
  },
}));

vi.mock('@/lib/counselor/assignment', () => ({
  assignMemberCounselor: mocks.assignMemberCounselor,
}));

vi.mock('@/lib/notifications/create', () => ({
  createNotification: mocks.createNotification,
}));

vi.mock('@/lib/auth/roles', () => ({
  isAdmin: vi.fn(async () => false),
  isAdminInOrg: vi.fn(async () => false),
  isSuperAdmin: vi.fn(async () => false),
}));

import { prisma } from '@/lib/db/prisma';
import { ensureSelfServeCounselorAssigned } from '@/lib/counselor/autoAssign';
import { applySoleCounselorOps, type SoleCounselorPlan } from '@/lib/counselor/soleCounselorOps';
import { assertStaffCanAccessThread } from '@/lib/messages/counselorThread';

describe('partner-referred fallback ownership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.counselorAssignment.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.profile.findUnique).mockResolvedValue({ role: 'member' } as never);
    vi.mocked(prisma.userRole.findMany).mockResolvedValue([]);
    vi.mocked(prisma.counselor.findFirst).mockResolvedValue(null);
  });

  it('leaves partner-referred members to the partner when the partner has an active counselor', async () => {
    vi.mocked(prisma.partnerReferral.findFirst).mockResolvedValueOnce({ partnerId: 'p-1' } as never);
    vi.mocked(prisma.counselor.count).mockResolvedValueOnce(1);

    const res = await ensureSelfServeCounselorAssigned({ memberId: 'm-1', organizationId: 'org-1' });
    expect(res).toEqual({ assigned: false, counselorUserId: null, reason: 'partner_referred' });
    expect(mocks.assignMemberCounselor).not.toHaveBeenCalled();
  });

  it('falls back to the org WAP staff pool when the referring partner has zero active counselors', async () => {
    vi.mocked(prisma.partnerReferral.findFirst).mockResolvedValueOnce({ partnerId: 'p-empty' } as never);
    vi.mocked(prisma.counselor.count).mockResolvedValueOnce(0);
    vi.mocked(prisma.counselor.findMany).mockResolvedValue([
      { id: 'c-wap', userId: 'u-wap', createdAt: new Date('2026-01-01') },
    ] as never);
    vi.mocked(prisma.counselorAssignment.groupBy).mockResolvedValue([]);
    vi.mocked(prisma.user.updateMany).mockResolvedValueOnce({ count: 1 } as never);

    const res = await ensureSelfServeCounselorAssigned({ memberId: 'm-1', organizationId: 'org-1' });
    expect(res).toEqual({ assigned: true, counselorUserId: 'u-wap', reason: 'assigned' });
    expect(mocks.assignMemberCounselor).toHaveBeenCalledOnce();
  });
});

describe('applySoleCounselorOps zombie cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('deactivates zombie counselor_assignments atomically when deactivating an outgoing counselor', async () => {
    const plan: SoleCounselorPlan = {
      sole: {
        counselorId: 'c-sole',
        userId: 'u-sole',
        email: 'sole@workforceap.org',
        fullName: 'Sole Counselor',
        organizationId: 'org-1',
        active: true,
        affiliation: 'wap_staff',
      },
      otherActiveWapStaff: [
        {
          counselorId: 'c-outgoing',
          userId: 'u-outgoing',
          email: 'old@workforceap.org',
          fullName: 'Outgoing',
          activeCaseload: 3,
        },
      ],
      alreadyInactiveOthers: [],
      reassign: [],
      skipped: [],
      mikeOwnedThreadCount: 0,
    };

    const result = await applySoleCounselorOps(prisma as never, plan, {
      deactivateOthers: true,
      reassignUnassigned: false,
    });
    expect(result.deactivatedCounselorIds).toEqual(['c-outgoing']);
    expect(prisma.counselorAssignment.updateMany).toHaveBeenCalledWith({
      where: { counselorId: 'c-outgoing', active: true },
      data: { active: false },
    });
    expect(prisma.counselor.update).toHaveBeenCalledWith({
      where: { id: 'c-outgoing' },
      data: { active: false },
    });
  });
});

describe('assertStaffCanAccessThread unassigned WAP counselor safety net', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('allows an active same-org wap_staff counselor to open an unassigned member thread', async () => {
    vi.mocked(prisma.messageThread.findUnique).mockResolvedValueOnce({
      id: 't-1',
      kind: 'member',
      memberId: 'm-1',
      counselorUserId: null,
    } as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ organizationId: 'org-1' } as never);
    vi.mocked(prisma.counselorAssignment.findFirst)
      .mockResolvedValueOnce(null) // not assigned to this counselor
      .mockResolvedValueOnce(null); // no active owner at all
    vi.mocked(prisma.counselor.findFirst).mockResolvedValueOnce({ id: 'c-wap' } as never);

    const thread = await assertStaffCanAccessThread('u-wap', 't-1');
    expect(thread).toEqual(expect.objectContaining({ id: 't-1' }));
  });

  it('blocks a wap_staff counselor from opening a thread actively owned by another counselor', async () => {
    vi.mocked(prisma.messageThread.findUnique).mockResolvedValueOnce({
      id: 't-2',
      kind: 'member',
      memberId: 'm-2',
      counselorUserId: 'u-other',
    } as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ organizationId: 'org-1' } as never);
    vi.mocked(prisma.counselorAssignment.findFirst)
      .mockResolvedValueOnce(null) // not assigned to caller
      .mockResolvedValueOnce({ id: 'ca-other' } as never); // actively owned by another counselor
    vi.mocked(prisma.counselor.findFirst).mockResolvedValueOnce({ id: 'c-wap' } as never);

    const thread = await assertStaffCanAccessThread('u-wap', 't-2');
    expect(thread).toBeNull();
  });
});
