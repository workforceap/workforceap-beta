// @vitest-environment node
/**
 * Employer hired leftover vs a placement the row does not match.
 * `notifyAndRecordPlacement` currently still tells the member "You're
 * hired!" then leaves the row alone (`reported_to_staff`) and currently
 * skips the employer congratulations (pinned). A writer throw is captured
 * and cannot fail the already-committed status update. Writer outcomes
 * stay in recordPlacementFromApplication.test.ts; member confirm copy
 * stays in member-confirm-placement.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  recordPlacement: vi.fn(),
  createNotification: vi.fn(),
  captureApiError: vi.fn(),
  employerFindUnique: vi.fn(),
  applicationFindUnique: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/placement/recordPlacementFromApplication', () => ({
  recordPlacementFromApplication: h.recordPlacement,
}));
vi.mock('@/lib/notifications/create', () => ({ createNotification: h.createNotification }));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: h.captureApiError }));
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    employer: { findUnique: h.employerFindUnique },
    jobPostingApplication: { findUnique: h.applicationFindUnique },
  },
}));

const { notifyAndRecordPlacement } = await import('@/lib/employer/applicationStatusEffects');

const MEMBER_ID = 'member-1';
const EMPLOYER_ID = 'employer-1';
const APPLICATION_ID = 'posting-app-1';

describe('notifyAndRecordPlacement leftover hire mismatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.createNotification.mockResolvedValue({});
    h.employerFindUnique.mockResolvedValue({ companyName: 'Acme Corporation', userId: 'employer-user' });
    h.applicationFindUnique.mockResolvedValue({ job: { title: 'Help Desk Technician' } });
    h.recordPlacement.mockResolvedValue({
      outcome: 'reported_to_staff',
      placement: { id: 'placement-1', employerName: 'Old Co', jobTitle: 'Help desk' },
    });
  });

  it('currently still tells the member they were hired, then skips the employer congratulations', async () => {
    await notifyAndRecordPlacement({
      applicationId: APPLICATION_ID,
      studentId: MEMBER_ID,
      employerId: EMPLOYER_ID,
      nextStatus: 'hired',
    });

    expect(h.recordPlacement).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: MEMBER_ID,
        employerName: 'Acme Corporation',
        jobTitle: 'Help Desk Technician',
        source: 'employer_hired',
        applicationId: APPLICATION_ID,
        actorUserId: 'employer-user',
      }),
    );
    const notified = h.createNotification.mock.calls.map((call: unknown[]) => call[0] as { userId: string; title: string });
    expect(notified.map((n) => n.userId)).toEqual([MEMBER_ID]);
    expect(notified[0]?.title).toBe("You're hired!");
    expect(notified.some((n) => n.title === 'Great hire! Post your next role')).toBe(false);
  });

  it('captures a writer throw and still keeps the member hire notice', async () => {
    h.recordPlacement.mockRejectedValue(new Error('placement_records unavailable'));

    await expect(
      notifyAndRecordPlacement({
        applicationId: APPLICATION_ID,
        studentId: MEMBER_ID,
        employerId: EMPLOYER_ID,
        nextStatus: 'hired',
      }),
    ).resolves.toBeUndefined();

    expect(h.captureApiError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ route: 'employer/applications-status-effects' }),
    );
    expect(h.createNotification).toHaveBeenCalledTimes(1);
    expect(h.createNotification.mock.calls[0]?.[0]).toMatchObject({
      userId: MEMBER_ID,
      title: "You're hired!",
    });
  });
});
