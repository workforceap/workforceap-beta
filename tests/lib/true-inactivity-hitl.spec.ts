import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendStuck: vi.fn(async () => ({ ok: true })),
  sendMomentum: vi.fn(async () => ({ ok: true })),
  persistEvent: vi.fn(async () => undefined),
  recordNudgeSent: vi.fn(async () => undefined),
  classifyTrueInactivity: vi.fn(),
  resolveAttribution: vi.fn(),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: { findUnique: vi.fn(), findFirst: vi.fn() },
    memberEvent: { findFirst: vi.fn(), findMany: vi.fn() },
    counselorAssignment: { findFirst: vi.fn() },
    message: { findFirst: vi.fn() },
    counselorNote: { findFirst: vi.fn() },
    advisorSessionNote: { findFirst: vi.fn() },
    aIToolResult: { findFirst: vi.fn() },
    trainingCourseWork: { findFirst: vi.fn() },
    trainingStudyPlan: { findFirst: vi.fn() },
    jobApplication: { findFirst: vi.fn() },
    courseraIdentityMapping: { findMany: vi.fn() },
    courseraCourseProgress: { findFirst: vi.fn() },
    courseraBadgeProgress: { findFirst: vi.fn() },
    courseProgress: { findMany: vi.fn() },
    $queryRaw: vi.fn(async () => [{ present: false }]),
  },
}));

vi.mock('@/lib/email', () => ({
  sendMemberStuckEmail: mocks.sendStuck,
  sendMemberMomentumEmail: mocks.sendMomentum,
}));

vi.mock('@/lib/events/track', () => ({
  persistEvent: mocks.persistEvent,
}));

vi.mock('@/lib/cron/nudgeThrottle', () => ({
  recordNudgeSent: mocks.recordNudgeSent,
}));

vi.mock('@/lib/coursera/learnerProgress', () => ({
  fetchLearnerProgressFromB4B: vi.fn(async () => new Map()),
  getLearnerProgressLastActivity: vi.fn(() => null),
}));

vi.mock('@/lib/member/memberProgramTrainingView', () => ({
  loadMemberProgramTrainingView: vi.fn(async () => null),
}));

import { prisma } from '@/lib/db/prisma';
import {
  evaluateTrueInactivity,
  type ActivitySignalSnapshot,
} from '@/lib/member/trueInactivityClassifier';
import {
  TEAM_COUNSELOR_ATTRIBUTION,
  formatCounselorActionClause,
  resolveAttributionFromFacts,
} from '@/lib/counselor/safeAttribution';
import {
  HITL_EVENT_APPROVED_SENT,
  HITL_EVENT_DISMISSED,
  HITL_EVENT_DOWNGRADED_MOMENTUM,
  HITL_EVENT_QUEUED,
  HITL_EVENT_SNOOZED,
  executeHitlOutreachAction,
  queueHitlOutreachCandidate,
} from '@/lib/counselor/hitlOutreachQueue';
import { memberStuckHtml } from '@/emails/member-stuck';
import { memberComeBackHtml, memberComeBackSubject } from '@/emails/member-come-back';
import { memberMomentumHtml, memberMomentumSubject } from '@/emails/member-momentum';

const NOW = new Date('2026-12-18T12:00:00Z');
const DAY = 86_400_000;
const daysAgo = (d: number) => new Date(NOW.getTime() - d * DAY);

function baseSnapshot(over: Partial<ActivitySignalSnapshot> = {}): ActivitySignalSnapshot {
  return {
    lastLoginAt: null,
    lastMemberEventAt: null,
    lastSkillMissionEventAt: null,
    lastAiToolAt: null,
    lastAssessmentAt: null,
    lastInterviewSignalAt: null,
    lastTrainingCourseWorkAt: null,
    lastStudyPlanAt: null,
    lastJobApplicationAt: null,
    lastMemberMessageAt: null,
    lastCourseProgressAt: null,
    lastCourseraCourseProgressAt: null,
    lastCourseraBadgeProgressAt: null,
    lastB4BActivityAt: null,
    lastXapiEventAt: null,
    hasProgramEnrollment: true,
    courseraEnrollmentApproved: true,
    b4bCoverage: 'complete',
    orgLastB4BSyncAt: daysAgo(0.1),
    hasSyncedCourseraRows: true,
    hasUnresolvedXapiEvents: false,
    allCoursesComplete: false,
    hasAnyCourseProgress: true,
    ...over,
  };
}

describe('evaluateTrueInactivity', () => {
  it('classifies an active Coursera learner with no portal login for 21d as making_progress', () => {
    const res = evaluateTrueInactivity(
      baseSnapshot({
        lastLoginAt: daysAgo(21),
        lastB4BActivityAt: daysAgo(1),
      }),
      { now: NOW },
    );
    expect(res.verdict).toBe('making_progress');
    expect(res.activeSources).toContain('coursera_b4b');
  });

  it('credits Skill Missions, AI tools, assessments, and member messages as making_progress', () => {
    expect(
      evaluateTrueInactivity(baseSnapshot({ lastSkillMissionEventAt: daysAgo(2) }), { now: NOW }).verdict,
    ).toBe('making_progress');
    expect(
      evaluateTrueInactivity(baseSnapshot({ lastAiToolAt: daysAgo(3) }), { now: NOW }).verdict,
    ).toBe('making_progress');
    expect(
      evaluateTrueInactivity(baseSnapshot({ lastAssessmentAt: daysAgo(1) }), { now: NOW }).verdict,
    ).toBe('making_progress');
    expect(
      evaluateTrueInactivity(baseSnapshot({ lastMemberMessageAt: daysAgo(4) }), { now: NOW }).verdict,
    ).toBe('making_progress');
  });

  it('returns sync_unverified when B4B is unavailable, org sync is stale, or xAPI events are unresolved', () => {
    expect(
      evaluateTrueInactivity(baseSnapshot({ b4bCoverage: 'unavailable', lastLoginAt: daysAgo(30) }), { now: NOW }).verdict,
    ).toBe('sync_unverified');
    expect(
      evaluateTrueInactivity(baseSnapshot({ orgLastB4BSyncAt: daysAgo(2), lastLoginAt: daysAgo(30) }), { now: NOW }).verdict,
    ).toBe('sync_unverified');
    expect(
      evaluateTrueInactivity(baseSnapshot({ hasUnresolvedXapiEvents: true, lastLoginAt: daysAgo(30) }), { now: NOW }).verdict,
    ).toBe('sync_unverified');
  });

  it('returns true_inactivity only when sync is verified and every signal is idle >= 14d', () => {
    const res = evaluateTrueInactivity(
      baseSnapshot({
        lastLoginAt: daysAgo(20),
        lastCourseProgressAt: daysAgo(18),
        lastB4BActivityAt: daysAgo(18),
      }),
      { now: NOW },
    );
    expect(res.verdict).toBe('true_inactivity');
    expect(res.daysSinceAnyActivity).toBe(18);
  });
});

describe('safe counselor attribution & email templates', () => {
  const activeCounselor = {
    active: true,
    counselor: {
      active: true,
      userId: 'c-user-1',
      user: { fullName: 'Michael Brown', organizationId: 'org-1', deletedAt: null },
    },
  };

  it('uses team attribution for unowned carryover without human touch', () => {
    const attr = resolveAttributionFromFacts({
      memberOrganizationId: 'org-1',
      assignment: activeCounselor,
      hasHumanTouch: false,
    });
    expect(attr.isNamed).toBe(false);
    expect(attr.sentenceName).toBe(TEAM_COUNSELOR_ATTRIBUTION);
  });

  it('uses team attribution for deactivated, deleted, or cross-org counselors', () => {
    expect(
      resolveAttributionFromFacts({
        memberOrganizationId: 'org-1',
        assignment: { ...activeCounselor, counselor: { ...activeCounselor.counselor, active: false } },
        hasHumanTouch: true,
      }).isNamed,
    ).toBe(false);
    expect(
      resolveAttributionFromFacts({
        memberOrganizationId: 'org-1',
        assignment: {
          ...activeCounselor,
          counselor: {
            ...activeCounselor.counselor,
            user: { ...activeCounselor.counselor.user, deletedAt: new Date() },
          },
        },
        hasHumanTouch: true,
      }).isNamed,
    ).toBe(false);
    expect(
      resolveAttributionFromFacts({
        memberOrganizationId: 'org-other',
        assignment: activeCounselor,
        hasHumanTouch: true,
      }).isNamed,
    ).toBe(false);
  });

  it('names counselor when active, same-org, non-deleted, and has human touch', () => {
    const attr = resolveAttributionFromFacts({
      memberOrganizationId: 'org-1',
      assignment: activeCounselor,
      hasHumanTouch: true,
    });
    expect(attr.isNamed).toBe(true);
    expect(attr.displayName).toBe('Michael Brown');
  });

  it('fixes broken capitalization on generic fallback in stuck & come-back emails', () => {
    expect(formatCounselorActionClause('Your WorkforceAP counselor')).toEqual({
      isTeam: true,
      label: TEAM_COUNSELOR_ATTRIBUTION,
    });
    const stuck = memberStuckHtml({ firstName: 'Olubodun', counselorName: 'Your WorkforceAP counselor' });
    expect(stuck).toContain('Send our WorkforceAP counselor team a message');
    expect(stuck).not.toContain('Send Your WorkforceAP counselor');

    const comeBack = memberComeBackHtml({
      firstName: 'Olubodun',
      counselorName: 'Your WorkforceAP counselor',
      nextBestActionUrl: 'https://www.workforceap.org/dashboard',
    });
    expect(comeBack).toContain('Our WorkforceAP counselor team has a quick question');
    expect(memberComeBackSubject('Your WorkforceAP counselor')).toBe(
      'Your WorkforceAP counselor team has a quick question for you',
    );
  });

  it('renders positive momentum email with zero stall language and escapes HTML', () => {
    const html = memberMomentumHtml({
      firstName: 'Olubodun <script>',
      counselorName: 'Your WorkforceAP counselor',
      programTitle: 'Networking & Cybersecurity',
      dashboardUrl: 'https://www.workforceap.org/dashboard',
    });
    expect(memberMomentumSubject).toMatch(/momentum/i);
    expect(html).toContain('Olubodun &lt;script&gt;');
    expect(html).toContain('Networking &amp; Cybersecurity');
    expect(html).toContain('our WorkforceAP counselor team');
    expect(html).not.toMatch(/stalled|unstuck|behind/i);
  });
});

describe('HITL outreach queue & live re-verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      id: 'm-1',
      email: 'learner@example.org',
      fullName: 'Olubodun Akinwande',
      organizationId: 'org-1',
      enrolledProgram: 'cybersecurity-professional-certificate-google',
      courseraEnrollmentApproved: true,
      lastLoginAt: daysAgo(2),
      assessmentCompletedAt: null,
      interviewRequestedAt: null,
      interviewCompletedAt: null,
      deletedAt: null,
      courseEnrollments: [],
    } as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValue({ id: 'c-1', fullName: 'Coach Pat' } as never);
    vi.mocked(prisma.memberEvent.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.aIToolResult.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.trainingCourseWork.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.trainingStudyPlan.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.jobApplication.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.message.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.courseraIdentityMapping.findMany).mockResolvedValue([]);
    vi.mocked(prisma.courseraCourseProgress.findFirst).mockResolvedValue({ lastSyncedAt: new Date() } as never);
    vi.mocked(prisma.courseraBadgeProgress.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.courseProgress.findMany).mockResolvedValue([]);
  });

  it('refuses to queue non-true_inactivity verdicts', async () => {
    const res = await queueHitlOutreachCandidate({
      userId: 'm-1',
      proposedKind: 'stuck',
      classification: {
        verdict: 'making_progress',
        lastActivityAt: new Date(),
        daysSinceAnyActivity: 1,
        activeSources: ['coursera_b4b'],
        reasons: ['Active'],
      },
      source: 'at_risk_alerts',
    });
    expect(res).toEqual({ queued: false, reason: 'not_true_inactivity' });
    expect(mocks.persistEvent).not.toHaveBeenCalled();
  });

  it('queues true_inactivity once within 7 days', async () => {
    const res = await queueHitlOutreachCandidate({
      userId: 'm-1',
      proposedKind: 'stuck',
      classification: {
        verdict: 'true_inactivity',
        lastActivityAt: daysAgo(20),
        daysSinceAnyActivity: 20,
        activeSources: [],
        reasons: ['Idle 20d'],
      },
      source: 'at_risk_alerts',
    });
    expect(res).toEqual({ queued: true });
    expect(mocks.persistEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: HITL_EVENT_QUEUED, userId: 'm-1' }),
      expect.anything(),
    );
  });

  it('downgrades approve_stall_email to positive momentum check-in when live check finds recent activity', async () => {
    vi.mocked(prisma.memberEvent.findFirst).mockResolvedValue({ createdAt: new Date() } as never);
    const result = await executeHitlOutreachAction({
      actorUserId: 'c-1',
      memberId: 'm-1',
      action: 'approve_stall_email',
      alertId: 'alert-1',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.outcome).toBe('downgraded_to_momentum');
      expect(result.emailSent).toBe(true);
    }
    expect(mocks.sendStuck).not.toHaveBeenCalled();
    expect(mocks.sendMomentum).toHaveBeenCalledOnce();
    expect(mocks.persistEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: HITL_EVENT_DOWNGRADED_MOMENTUM }),
      expect.anything(),
    );
  });

  it('blocks approve_stall_email when live Coursera sync is unverified', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      id: 'm-1',
      email: 'learner@example.org',
      fullName: 'Unverified Learner',
      organizationId: 'org-1',
      enrolledProgram: 'cybersecurity-professional-certificate-google',
      courseraEnrollmentApproved: true,
      lastLoginAt: daysAgo(30),
      assessmentCompletedAt: null,
      interviewRequestedAt: null,
      interviewCompletedAt: null,
      deletedAt: null,
      courseEnrollments: [],
    } as never);
    vi.mocked(prisma.courseraCourseProgress.findFirst).mockResolvedValue(null);
    const result = await executeHitlOutreachAction({
      actorUserId: 'c-1',
      memberId: 'm-1',
      action: 'approve_stall_email',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.outcome).toBe('blocked_sync_unverified');
      expect(result.emailSent).toBe(false);
    }
    expect(mocks.sendStuck).not.toHaveBeenCalled();
    expect(mocks.sendMomentum).not.toHaveBeenCalled();
  });

  it('sends stall email with actor attribution when learner has no enrollment and is verified idle >= 14d', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      id: 'm-1',
      email: 'learner@example.org',
      fullName: 'Idle Learner',
      organizationId: 'org-1',
      enrolledProgram: null,
      courseraEnrollmentApproved: false,
      lastLoginAt: daysAgo(25),
      assessmentCompletedAt: null,
      interviewRequestedAt: null,
      interviewCompletedAt: null,
      deletedAt: null,
      courseEnrollments: [],
    } as never);
    const result = await executeHitlOutreachAction({
      actorUserId: 'c-1',
      memberId: 'm-1',
      action: 'approve_stall_email',
      alertId: 'alert-1',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.outcome).toBe('sent_stall');
      expect(result.emailSent).toBe(true);
    }
    expect(mocks.sendStuck).toHaveBeenCalledWith({
      to: 'learner@example.org',
      firstName: 'Idle',
      counselorName: 'Coach Pat',
    });
    expect(mocks.persistEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: HITL_EVENT_APPROVED_SENT }),
      expect.anything(),
    );
  });

  it('snoozes and dismisses without sending any email', async () => {
    const snooze = await executeHitlOutreachAction({
      actorUserId: 'c-1',
      memberId: 'm-1',
      action: 'snooze_outreach',
      alertId: 'alert-1',
    });
    expect(snooze.ok && snooze.outcome === 'snoozed' && !snooze.emailSent).toBe(true);
    expect(mocks.persistEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: HITL_EVENT_SNOOZED }),
      expect.anything(),
    );

    const dismiss = await executeHitlOutreachAction({
      actorUserId: 'c-1',
      memberId: 'm-1',
      action: 'dismiss_outreach',
      alertId: 'alert-1',
    });
    expect(dismiss.ok && dismiss.outcome === 'dismissed' && !dismiss.emailSent).toBe(true);
    expect(mocks.persistEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: HITL_EVENT_DISMISSED }),
      expect.anything(),
    );
    expect(mocks.sendStuck).not.toHaveBeenCalled();
    expect(mocks.sendMomentum).not.toHaveBeenCalled();
  });
});
