// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  sendStuck: vi.fn(async () => ({ ok: true })),
  sendMomentum: vi.fn(async () => ({ ok: true })),
  persistEvent: vi.fn(async () => undefined),
  recordNudgeSent: vi.fn(async () => undefined),
  fetchProgress: vi.fn(),
  lastActivity: vi.fn(),
  trainingView: vi.fn(),
  sendComeBack: vi.fn(async () => ({ ok: true })),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    user: { findUnique: vi.fn(), findFirst: vi.fn() },
    atRiskAlert: { findFirst: vi.fn(), createMany: vi.fn(), updateMany: vi.fn() },
    memberNudgeLog: { findFirst: vi.fn() },
    memberEvent: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    counselorAssignment: { findFirst: vi.fn() },
    message: { findFirst: vi.fn() },
    counselorNote: { findFirst: vi.fn() },
    advisorSessionNote: { findFirst: vi.fn() },
    aIToolResult: { findFirst: vi.fn() },
    trainingCourseWork: { findFirst: vi.fn() },
    trainingStudyPlan: { findFirst: vi.fn() },
    jobApplication: { findFirst: vi.fn() },
    courseraIdentityMapping: { findMany: vi.fn() },
    courseraCourseProgress: { findFirst: vi.fn(), aggregate: vi.fn() },
    courseraBadgeProgress: { aggregate: vi.fn() },
    courseProgress: { aggregate: vi.fn() },
    $queryRaw: vi.fn(async () => [{ present: false }]),
  },
}));

vi.mock('@/lib/email', () => ({
  sendMemberStuckEmail: mocks.sendStuck,
  sendMemberComeBackEmail: mocks.sendComeBack,
  sendMemberMomentumEmail: mocks.sendMomentum,
}));

vi.mock('@/lib/events/track', () => ({
  persistEvent: mocks.persistEvent,
}));

vi.mock('@/lib/cron/nudgeThrottle', () => ({
  recordNudgeSent: mocks.recordNudgeSent,
}));

vi.mock('@/lib/coursera/learnerProgress', () => ({
  fetchLearnerProgressFromB4B: mocks.fetchProgress,
  getLearnerProgressLastActivity: mocks.lastActivity,
}));

vi.mock('@/lib/member/memberProgramTrainingView', () => ({
  loadMemberProgramTrainingView: mocks.trainingView,
}));

import { prisma } from '@/lib/db/prisma';
import {
  classifyMemberTrueInactivity,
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
  loadPendingHitlOutreachByUserId,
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

  it.each([
    { lastB4BActivityAt: null },
    { b4bCoverage: 'capped' as const },
    { b4bCoverage: 'skipped' as const },
    { hasSyncedCourseraRows: false },
    { courseraEnrollmentApproved: false },
    { orgLastB4BSyncAt: null },
  ])('will not infer inactivity from incomplete evidence: %o', (over) => {
    const snapshot = baseSnapshot({ lastLoginAt: daysAgo(25), lastB4BActivityAt: daysAgo(18), ...over });
    expect(evaluateTrueInactivity(snapshot, { now: NOW }).verdict).toBe('sync_unverified');
    expect(evaluateTrueInactivity({ ...snapshot, lastCourseProgressAt: daysAgo(1) }, { now: NOW }).verdict)
      .toBe('making_progress');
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
  const program = 'cybersecurity-professional-certificate-google';
  const member = {
    id: 'm-1', email: 'learner@example.org', fullName: 'Idle Learner',
    organizationId: 'org-1', enrolledProgram: program, courseraEnrollmentApproved: true,
    lastLoginAt: new Date(Date.now() - 25 * DAY), assessmentCompletedAt: null,
    interviewRequestedAt: null, interviewCompletedAt: null, deletedAt: null, courseEnrollments: [],
  };
  const eligible = { ...member, notificationsReminders: true };
  const formerEnrollment = {
    organizationId: 'former-org', programSlug: program, isPrimary: true, curriculumVersion: 'legacy-v1',
  };
  const transferred = { ...eligible, courseEnrollments: [formerEnrollment] };
  const assignedCourse = {
    contentType: 'Course', contentId: 'N0l8fiV4Ee6DuxLo8f8SVQ', programId: 'TpIlAogTQ8-SJQKIE8PP9w',
    collectionId: '81uci', lastActivityAt: new Date(Date.now() - 18 * DAY),
  };
  const decision = {
    actorUserId: 'c-1', memberId: 'm-1', organizationId: 'org-1', queueId: 'queue-1', alertId: 'alert-1',
  };
  const approve = () => executeHitlOutreachAction({ ...decision, action: 'approve_stall_email' });
  const queued = {
    user: eligible, eventName: HITL_EVENT_QUEUED, id: decision.queueId, entityId: decision.alertId, createdAt: new Date(),
    metadata: { programSlug: program, organizationId: 'org-1', proposedKind: 'stuck', verdict: 'true_inactivity' },
  };
  type EventRow = { eventName: string; id: string; createdAt: Date };
  let latest: EventRow | null;

  beforeEach(() => {
    vi.clearAllMocks();
    latest = queued;
    // Serialize transaction callbacks like the real per-member lock. Claim
    // persistence changes the event the next worker observes.
    let pending = Promise.resolve();
    vi.mocked(prisma.$transaction).mockImplementation((async (callback: (tx: typeof prisma) => Promise<void>) => {
      const next = pending.then(() => callback(prisma));
      pending = next;
      return next;
    }) as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue(member as never);
    vi.mocked(prisma.user.findFirst).mockResolvedValue(member as never);
    vi.mocked(prisma.memberEvent.findFirst).mockImplementation((async (args: { where: { entityType?: string } }) =>
      args.where.entityType === 'hitl_outreach' ? latest : null) as never);
    vi.mocked(prisma.memberEvent.findMany).mockImplementation((async () => latest ? [{ ...latest, user: eligible }] : []) as never);
    // Force timestamp collisions and IDs that sort behind queue-1. Sorting
    // by insertion order in this mock would hide a replay bug in Postgres.
    const rows: EventRow[] = [queued];
    const refresh = () => {
      latest = rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))[0];
    };
    mocks.persistEvent.mockImplementation((async (data: { eventName: string }) => {
      const event = { ...data, id: `event-${rows.length}`, createdAt: queued.createdAt };
      rows.push(event);
      refresh();
      return event;
    }) as never);
    vi.mocked(prisma.memberEvent.update).mockImplementation((async (args: { where: { id: string }; data: { createdAt: Date } }) => {
      const event = rows.find((row) => row.id === args.where.id)!;
      event.createdAt = args.data.createdAt;
      refresh();
      return event;
    }) as never);
    vi.mocked(prisma.atRiskAlert.findFirst).mockImplementation((async ({ where }: { where: { id?: string } }) =>
      where.id === decision.alertId ? { id: decision.alertId } : null) as never);
    vi.mocked(prisma.atRiskAlert.createMany).mockResolvedValue({ count: 1 });
    vi.mocked(prisma.atRiskAlert.updateMany).mockResolvedValue({ count: 1 });
    vi.mocked(prisma.memberNudgeLog.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.counselorAssignment.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.aIToolResult.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.trainingCourseWork.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.trainingStudyPlan.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.jobApplication.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.message.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.courseraIdentityMapping.findMany).mockResolvedValue([]);
    vi.mocked(prisma.courseraCourseProgress.findFirst).mockResolvedValue({ lastSyncedAt: new Date() } as never);
    vi.mocked(prisma.courseraCourseProgress.aggregate).mockResolvedValue({ _max: {} } as never);
    vi.mocked(prisma.courseraBadgeProgress.aggregate).mockResolvedValue({ _max: {} } as never);
    vi.mocked(prisma.courseProgress.aggregate).mockResolvedValue({ _max: {} } as never);
    mocks.fetchProgress.mockResolvedValue(Object.assign(
      new Map([[assignedCourse.contentId, assignedCourse]]), { coverage: 'complete' },
    ));
    mocks.lastActivity.mockReturnValue(new Date(Date.now() - 18 * DAY));
    mocks.trainingView.mockResolvedValue({ allCoursesComplete: false, lastTrainingActivityAt: null });
  });

  it.each([
    ['reminders disabled', { notificationsReminders: false }],
    ['only a former organization has an enrollment', transferred],
    ['changed organization', { organizationId: 'org-2' }],
    ['changed program', { enrolledProgram: 'comptia-security-professional-certificate' }],
    ['deleted learner', { deletedAt: new Date() }],
  ])('hides a stale pending decision after %s', async (_label, change) => {
    vi.mocked(prisma.memberEvent.findMany).mockResolvedValueOnce([
      { ...queued, userId: member.id, user: { ...eligible, ...change } },
    ] as never);
    expect((await loadPendingHitlOutreachByUserId([member.id])).has(member.id)).toBe(false);
  });

  it('does not infer a legacy program or query Coursera from a former organization enrollment', async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(transferred as never);
    expect((await classifyMemberTrueInactivity(member.id)).verdict).toBe('sync_unverified');
    expect(mocks.fetchProgress).not.toHaveBeenCalled();
    expect(mocks.trainingView).not.toHaveBeenCalled();
  });

  it('rejects an approval before claiming the case if only the previous organization has an enrollment', async () => {
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce(transferred as never);
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    expect(prisma.atRiskAlert.updateMany).not.toHaveBeenCalled();
    expect(mocks.persistEvent).not.toHaveBeenCalled();
    expect(mocks.sendStuck).not.toHaveBeenCalled();
  });

  it('uses the current organization over a foreign primary for the live check and saved decision', async () => {
    const mixed = {
      ...eligible,
      courseEnrollments: [
        { ...formerEnrollment, programSlug: 'former-program' },
        { ...formerEnrollment, organizationId: member.organizationId, isPrimary: false },
      ],
    };
    vi.mocked(prisma.user.findUnique).mockResolvedValueOnce(mixed as never);
    expect((await classifyMemberTrueInactivity(member.id)).verdict).toBe('true_inactivity');
    expect(mocks.fetchProgress).toHaveBeenCalledWith(member.email, expect.objectContaining({ programSlug: program }));
    vi.mocked(prisma.memberEvent.findMany).mockResolvedValueOnce([
      { ...queued, userId: member.id, user: mixed },
    ] as never);
    expect((await loadPendingHitlOutreachByUserId([member.id])).has(member.id)).toBe(true);
  });

  it('keeps quieter members visible beyond 500 newer outreach events for the same page', async () => {
    const busy = Array.from({ length: 64 }, (_, i) => `busy-${i}`);
    const requested = [...busy, member.id];
    const now = Date.now();
    const history = Array.from({ length: 8 }, (_, round) => busy.map((userId, index) => ({
      ...queued, userId, id: `${userId}-${round}`, entityId: `alert-${userId}`,
      eventName: (round + index) % 2 === 0 ? 'hitl_outreach_claimed' : HITL_EVENT_QUEUED,
      createdAt: new Date(now - round * 60_000),
    }))).flat();
    history.push({ ...queued, userId: member.id, eventName: HITL_EVENT_QUEUED, createdAt: new Date(now - DAY) });
    vi.mocked(prisma.memberEvent.findMany).mockImplementationOnce((async (
      { take, distinct }: { take?: number; distinct?: string[] },
    ) => {
      const rows = distinct?.includes('userId')
        ? history.filter((row, i) => history.findIndex((item) => item.userId === row.userId) === i)
        : history;
      return rows.slice(0, take);
    }) as never);

    const pending = await loadPendingHitlOutreachByUserId(requested);
    expect(pending.get(member.id)?.queueId).toBe(decision.queueId);
    expect(pending.has(busy[0])).toBe(false);
    expect(pending.get(busy[1])?.queueId).toBe('busy-1-0');
    expect(pending.size).toBe(33);
    expect(prisma.memberEvent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        userId: { in: requested }, entityType: 'hitl_outreach', createdAt: { gte: expect.any(Date) },
      }),
      distinct: ['userId'],
      orderBy: [{ userId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
    }));
  });

  it('refuses to queue non-true_inactivity verdicts', async () => {
    const res = await queueHitlOutreachCandidate({
      userId: 'm-1',
      organizationId: 'org-1',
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
    latest = null;
    vi.mocked(prisma.atRiskAlert.findFirst)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'alert-1' } as never);
    const res = await queueHitlOutreachCandidate({
      userId: 'm-1',
      organizationId: 'org-1',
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
    expect(prisma.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ organizationId: 'org-1', id: 'm-1' }),
    }));
    expect(prisma.atRiskAlert.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ userId: 'm-1', status: 'open' })],
      skipDuplicates: true,
    });
    expect(mocks.persistEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: HITL_EVENT_QUEUED, userId: 'm-1', entityId: 'alert-1' }),
      expect.anything(),
    );
  });

  it('downgrades approve_stall_email to positive momentum check-in when live check finds recent activity', async () => {
    mocks.lastActivity.mockReturnValue(new Date());
    const result = await approve();
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(2);
    expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'm-1', organizationId: 'org-1' }),
    }));
    expect(mocks.fetchProgress).toHaveBeenCalledWith('learner@example.org', expect.objectContaining({
      programSlug: program, skipCache: true,
    }));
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

  it.each(['complete-empty', 'capped', 'unrelated'])(
    'blocks an actual approval with recent org sync but %s live evidence', async (kind) => {
      const entry = kind === 'unrelated' ? { ...assignedCourse, contentId: 'unrelated' } : assignedCourse;
      const progress = kind === 'complete-empty' ? new Map() : new Map([[entry.contentId, entry]]);
      mocks.fetchProgress.mockResolvedValueOnce(Object.assign(progress, {
        coverage: kind === 'capped' ? 'capped' : 'complete',
      }));
      if (!progress.size) mocks.lastActivity.mockReturnValueOnce(null);
      expect(await approve()).toMatchObject({ outcome: 'blocked_sync_unverified', emailSent: false });
      expect(mocks.sendStuck).not.toHaveBeenCalled();
      expect(mocks.sendMomentum).not.toHaveBeenCalled();
      expect(mocks.recordNudgeSent).not.toHaveBeenCalled();
    },
  );

  it.each(['course', 'badge', 'local'])('credits a newer %s completion independent of last activity order', async (kind) => {
    const completion = new Date();
    const old = assignedCourse.lastActivityAt;
    if (kind === 'course') vi.mocked(prisma.courseraCourseProgress.aggregate).mockResolvedValueOnce({
      _max: { lastActivityTime: old, completionTime: completion },
    } as never);
    if (kind === 'badge') vi.mocked(prisma.courseraBadgeProgress.aggregate).mockResolvedValueOnce({
      _max: { lastActivityTime: old, badgeCompletionTime: completion },
    } as never);
    if (kind === 'local') vi.mocked(prisma.courseProgress.aggregate).mockResolvedValueOnce({
      _max: { lastActivityAt: old, completedAt: completion },
    } as never);
    expect(await classifyMemberTrueInactivity(member.id)).toMatchObject({
      verdict: 'making_progress', lastActivityAt: completion,
    });
  });

  it('does not treat failed activity reads or an undated learner as verified idle', async () => {
    vi.mocked(prisma.jobApplication.findFirst).mockRejectedValueOnce(new Error('read failed'));
    expect((await classifyMemberTrueInactivity(member.id)).verdict).toBe('sync_unverified');
    vi.mocked(prisma.$queryRaw)
      .mockResolvedValueOnce([{ member_at: null, mission_at: null }])
      .mockRejectedValueOnce(new Error('probe failed'));
    expect((await classifyMemberTrueInactivity(member.id)).verdict).toBe('sync_unverified');
    const noProgram = baseSnapshot({ hasProgramEnrollment: false, b4bCoverage: 'skipped' });
    expect(evaluateTrueInactivity(noProgram, { now: NOW }).verdict).toBe('sync_unverified');
    expect(evaluateTrueInactivity({ ...noProgram, lastLoginAt: daysAgo(21) }, { now: NOW }).verdict)
      .toBe('true_inactivity');
  });

  it('blocks approve_stall_email when live Coursera sync is unverified', async () => {
    mocks.fetchProgress.mockResolvedValue(Object.assign(new Map(), { coverage: 'unavailable' }));
    const result = await approve();
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.outcome).toBe('blocked_sync_unverified');
      expect(result.emailSent).toBe(false);
    }
    expect(mocks.sendStuck).not.toHaveBeenCalled();
    expect(mocks.sendMomentum).not.toHaveBeenCalled();
  });

  it('keeps an unverified case actionable only via a fresh counselor decision and live check', async () => {
    mocks.fetchProgress.mockResolvedValueOnce(Object.assign(new Map(), { coverage: 'unavailable' }));
    expect(await approve()).toMatchObject({ outcome: 'blocked_sync_unverified', emailSent: false });
    const retry = (await loadPendingHitlOutreachByUserId([member.id])).get(member.id);
    expect(retry).toMatchObject({ alertId: decision.alertId, verdict: 'sync_unverified', proposedKind: 'stuck' });
    expect(retry!.queueId).not.toBe(decision.queueId);
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    expect(await queueHitlOutreachCandidate({
      userId: member.id, organizationId: member.organizationId, source: 'at_risk_alerts', proposedKind: 'stuck',
      classification: {
        verdict: 'true_inactivity', daysSinceAnyActivity: 25, lastActivityAt: member.lastLoginAt,
        activeSources: [], reasons: ['Idle 25d'],
      },
    })).toEqual({ queued: false, reason: 'already_queued_or_handled' });
    expect(mocks.sendStuck).not.toHaveBeenCalled();
    expect(mocks.sendMomentum).not.toHaveBeenCalled();
    expect(mocks.recordNudgeSent).not.toHaveBeenCalled();

    mocks.lastActivity.mockReturnValue(new Date());
    const retryApproval = () => executeHitlOutreachAction({
      ...decision, queueId: retry!.queueId, action: 'approve_stall_email',
    });
    const results = await Promise.all([retryApproval(), retryApproval()]);
    expect(results).toContainEqual(expect.objectContaining({ outcome: 'downgraded_to_momentum', emailSent: true }));
    expect(results).toContainEqual(expect.objectContaining({ ok: false, status: 409 }));
    expect(mocks.fetchProgress).toHaveBeenLastCalledWith(member.email, expect.objectContaining({ skipCache: true }));
    expect(mocks.sendMomentum).toHaveBeenCalledOnce();
    expect(mocks.sendStuck).not.toHaveBeenCalled();
    expect((await loadPendingHitlOutreachByUserId([member.id])).size).toBe(0);
  });

  it.each(['program', 'tenant', 'cooldown', 'resolved', 'superseded'])(
    'does not reopen a claim after the case changes: %s', async (change) => {
      mocks.fetchProgress.mockImplementationOnce(async () => {
        if (change === 'program') vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({
          ...member, enrolledProgram: 'other-program',
        } as never);
        if (change === 'tenant') vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({
          ...member, organizationId: 'other-org',
        } as never);
        if (change === 'cooldown') vi.mocked(prisma.memberNudgeLog.findFirst).mockResolvedValueOnce({ id: 'sent' } as never);
        if (change === 'resolved') vi.mocked(prisma.atRiskAlert.findFirst).mockResolvedValueOnce(null);
        if (change === 'superseded') latest = { ...latest!, id: 'different-claim' };
        return Object.assign(new Map(), { coverage: 'unavailable' });
      });
      expect(await approve()).toMatchObject({ outcome: 'blocked_sync_unverified', emailSent: false });
      expect((await loadPendingHitlOutreachByUserId([member.id])).size).toBe(0);
      expect(mocks.sendStuck).not.toHaveBeenCalled();
      expect(mocks.sendMomentum).not.toHaveBeenCalled();
    },
  );

  it.each(['stall', 'momentum', 'downgrade'])('rotates the decision after an explicit recipient skip: %s', async (kind) => {
    const skipped = { ok: false, skipped: true, error: 'suppressed_recipient' };
    if (kind === 'downgrade') mocks.lastActivity.mockReturnValue(new Date());
    (kind === 'stall' ? mocks.sendStuck : mocks.sendMomentum).mockResolvedValueOnce(skipped);
    const action = kind === 'momentum' ? 'send_momentum_email' : 'approve_stall_email';
    expect(await executeHitlOutreachAction({ ...decision, action })).toMatchObject({ ok: false, status: 409 });
    const retry = (await loadPendingHitlOutreachByUserId([member.id])).get(member.id);
    expect(retry).toMatchObject({ verdict: kind === 'downgrade' ? 'making_progress' : 'true_inactivity' });
    expect(retry!.queueId).not.toBe(decision.queueId);
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    expect(mocks.recordNudgeSent).not.toHaveBeenCalled();
  });

  it('permits a new review after failed pre-send attribution but never reuses the old decision', async () => {
    vi.mocked(prisma.counselorAssignment.findFirst).mockRejectedValueOnce(new Error('assignment unavailable'));
    await expect(approve()).rejects.toThrow('assignment unavailable');
    expect(mocks.sendStuck).not.toHaveBeenCalled();
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    const retry = (await loadPendingHitlOutreachByUserId([member.id])).get(member.id);
    expect(await executeHitlOutreachAction({
      ...decision, queueId: retry!.queueId, action: 'approve_stall_email', actorUserId: 'c-2',
    })).toMatchObject({ outcome: 'sent_stall' });
    expect(mocks.persistEvent).toHaveBeenCalledWith(expect.objectContaining({
      eventName: HITL_EVENT_APPROVED_SENT,
      metadata: expect.objectContaining({ actorUserId: 'c-2', attributedTo: 'WorkforceAP counselor team' }),
    }), expect.anything());
  });

  it('leaves provider errors locked even if the returned message resembles a local configuration error', async () => {
    const error = { ok: false, error: 'Email not configured' };
    mocks.sendStuck.mockResolvedValueOnce(error);
    expect(await approve()).toMatchObject({ ok: false, status: 502 });
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    expect((await loadPendingHitlOutreachByUserId([member.id])).size).toBe(0);
    expect(mocks.sendStuck).toHaveBeenCalledOnce();
  });

  it('sends once with team attribution if the actor has no verified assignment', async () => {
    const [result, replay] = await Promise.all([approve(), approve()]);
    expect(replay).toMatchObject({ ok: false, status: 409 });
    expect(mocks.sendStuck).toHaveBeenCalledOnce();
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.outcome).toBe('sent_stall');
      expect(result.emailSent).toBe(true);
    }
    expect(mocks.sendStuck).toHaveBeenCalledWith({
      to: 'learner@example.org',
      firstName: 'Idle',
      counselorName: 'WorkforceAP counselor team',
    });
    expect(mocks.persistEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: HITL_EVENT_APPROVED_SENT }),
      expect.anything(),
    );
  });

  it('refuses expired, resolved, stale, cooled-down and wrong-tenant decisions', async () => {
    latest = null;
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    latest = queued;
    vi.mocked(prisma.atRiskAlert.updateMany).mockResolvedValueOnce({ count: 0 });
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    vi.mocked(prisma.memberNudgeLog.findFirst).mockResolvedValueOnce({ id: 'recent' } as never);
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    for (const changed of [{ organizationId: 'other' }, { queueId: 'old' }, { alertId: 'other' }]) {
      expect(await executeHitlOutreachAction({ ...decision, ...changed, action: 'approve_stall_email' }))
        .toMatchObject({ ok: false, status: 409 });
    }
    expect(mocks.sendStuck).not.toHaveBeenCalled();
    expect(mocks.sendMomentum).not.toHaveBeenCalled();
  });

  it('never binds legacy template-only queues to a case or treats a staff claim as activity', async () => {
    const legacy = { ...queued, userId: member.id, entityId: 'stuck', metadata: {
      proposedKind: 'stuck', verdict: 'true_inactivity',
    } };
    latest = legacy;
    expect((await loadPendingHitlOutreachByUserId([member.id])).size).toBe(0);
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    expect(await executeHitlOutreachAction({ ...decision, alertId: 'stuck', action: 'approve_stall_email' }))
      .toMatchObject({ ok: false, status: 409 });
    expect(mocks.sendStuck).not.toHaveBeenCalled();
    latest = queued;
    expect(await approve()).toMatchObject({ outcome: 'sent_stall' });
    expect(prisma.$queryRaw).toHaveBeenCalledWith(
      expect.anything(), member.id, expect.arrayContaining(['hitl_outreach_claimed']),
    );
  });

  it('refuses to replay an uncertain delivery', async () => {
    mocks.sendStuck.mockRejectedValueOnce(new Error('timeout'));
    await expect(approve()).rejects.toThrow('timeout');
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    expect(mocks.sendStuck).toHaveBeenCalledOnce();
  });

  it('snoozes without sending and rejects stale approval', async () => {
    const snooze = await executeHitlOutreachAction({ ...decision, action: 'snooze_outreach' });
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    expect(snooze.ok && snooze.outcome === 'snoozed' && !snooze.emailSent).toBe(true);
    expect(mocks.persistEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: HITL_EVENT_SNOOZED }),
      expect.anything(),
    );

  });

  it('dismisses without sending and rejects stale approval', async () => {
    const dismiss = await executeHitlOutreachAction({ ...decision, action: 'dismiss_outreach' });
    expect(await approve()).toMatchObject({ ok: false, status: 409 });
    expect(dismiss.ok && dismiss.outcome === 'dismissed' && !dismiss.emailSent).toBe(true);
    expect(mocks.persistEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventName: HITL_EVENT_DISMISSED }),
      expect.anything(),
    );
    expect(mocks.sendStuck).not.toHaveBeenCalled();
    expect(mocks.sendMomentum).not.toHaveBeenCalled();
  });
});
