import 'server-only';

import { Prisma } from '@prisma/client';
import { interactiveTransactionsGuaranteed } from '@/lib/db/transactionPolicy';
import { prisma } from '@/lib/db/prisma';
import type { EventName } from '@/lib/events/names';
import { getProgramBySlug } from '@/lib/content/programs';
import {
  type SkillMissionDefinition,
} from '@/lib/content/skillMissionCatalog';
import { isMissionCourseComplete } from '@/lib/member/missionCourseUnlock';
import { normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';
import {
  buildSkillMissionEventKey,
  getMissionDefinitionForEventKey,
  resolveSkillMissionsForCurriculum,
} from '@/lib/member/skillMissionCurriculum';
import { persistEvent, type TrackEventParams } from '@/lib/events/track';

export { type SkillMissionDefinition };

export const MISSION_EVENT_SUBMITTED = 'skill_mission_submitted' satisfies EventName;
export const MISSION_EVENT_PASSED = 'skill_mission_passed' satisfies EventName;
export const MISSION_EVENT_RETRY = 'skill_mission_needs_retry' satisfies EventName;

export type MissionStatus = 'locked' | 'ready' | 'passed' | 'needs_retry';

export type MissionResult = {
  verdict: 'passed' | 'needs_retry';
  coachingNote: string;
  starStory: string;
  resumeBullet: string;
  skillsUnlocked: string[];
};

/** Quiz question as exposed to the client — correctIndex and explanation are
    server-only so answers can't be read out of the RSC payload/page source.
    Grading and feedback happen via the quiz-check + evaluate endpoints. */
export type ClientQuizQuestion = {
  text: string;
  options: [string, string, string, string];
};

export type SkillMissionSummaryItem = Omit<SkillMissionDefinition, 'quizQuestions'> & {
  quizQuestions: ClientQuizQuestion[];
  /** Separate drafts for different learners sharing the same browser tab. */
  draftOwnerId?: string;
  status: MissionStatus;
  completedAt: Date | null;
  latestResult: MissionResult | null;
  aiToolResultId: string | null;
};

export type SkillMissionSummary = {
  programSlug: string;
  programTitle: string | null;
  totalMissions: number;
  passedCount: number;
  readyCount: number;
  retryCount: number;
  streak: number;
  careerReadinessPct: number;
  demonstratedSkills: string[];
  missions: SkillMissionSummaryItem[];
};

function asRecord(v: unknown): Record<string, unknown> | null {
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    return v as Record<string, unknown>;
  }
  return null;
}

function parseMissionResult(metadata: unknown): {
  result: MissionResult | null;
  aiToolResultId: string | null;
} {
  const rec = asRecord(metadata);
  if (!rec) return { result: null, aiToolResultId: null };

  const verdict = rec['verdict'];
  if (verdict !== 'passed' && verdict !== 'needs_retry') {
    return { result: null, aiToolResultId: null };
  }

  const coachingNote = typeof rec['coachingNote'] === 'string' ? rec['coachingNote'] : '';
  const starStory = typeof rec['starStory'] === 'string' ? rec['starStory'] : '';
  const resumeBullet = typeof rec['resumeBullet'] === 'string' ? rec['resumeBullet'] : '';
  const rawSkills = rec['skillsUnlocked'];
  const skillsUnlocked: string[] = Array.isArray(rawSkills)
    ? rawSkills.filter((s): s is string => typeof s === 'string')
    : [];
  const aiToolResultId =
    typeof rec['aiToolResultId'] === 'string' ? rec['aiToolResultId'] : null;

  return {
    result: { verdict, coachingNote, starStory, resumeBullet, skillsUnlocked },
    aiToolResultId,
  };
}

export async function loadSkillMissionSummary(args: {
  userId: string;
  programSlug: string | null;
  curriculumVersion: string;
  completedCourseSlugs: string[];
  /** Optional normalized Coursera course IDs completed in CourseProgress/CourseraCourseProgress. */
  completedCourseraCourseIds?: string[];
}): Promise<SkillMissionSummary | null> {
  if (!args.programSlug) return null;
  const resolvedMissions = resolveSkillMissionsForCurriculum({
    programSlug: args.programSlug,
    curriculumVersion: args.curriculumVersion,
  });
  if (!resolvedMissions.length) return null;

  const missionKeys = resolvedMissions.map(({ definition }) =>
    buildSkillMissionEventKey({
      programSlug: args.programSlug!,
      curriculumVersion: args.curriculumVersion,
      missionCourseSlug: definition.courseSlug,
    }),
  );

  const events = await prisma.memberEvent.findMany({
    where: {
      userId: args.userId,
      entityType: 'skill_checkpoint',
      entityId: { in: missionKeys },
      eventName: { in: [MISSION_EVENT_PASSED, MISSION_EVENT_RETRY] },
    },
    orderBy: { createdAt: 'asc' },
    select: {
      eventName: true,
      entityId: true,
      createdAt: true,
      metadata: true,
    },
  });

  // Build map of entityId → latest event (most recent createdAt wins due to asc order)
  const latestEventMap = new Map<
    string,
    { eventName: string; createdAt: Date; metadata: unknown }
  >();
  for (const event of events) {
    if (event.entityId) {
      latestEventMap.set(event.entityId, {
        eventName: event.eventName,
        createdAt: event.createdAt,
        metadata: event.metadata,
      });
    }
  }

  const completedCourseIdSet = new Set(
    (args.completedCourseraCourseIds ?? [])
      .map((id) => normalizeCourseraCourseId(id))
      .filter(Boolean),
  );

  const missions: SkillMissionSummaryItem[] = resolvedMissions.map((resolved) => {
    const def = resolved.definition;
    const eventKey = buildSkillMissionEventKey({
      programSlug: args.programSlug!,
      curriculumVersion: args.curriculumVersion,
      missionCourseSlug: def.courseSlug,
    });
    const latestEvent = latestEventMap.get(eventKey) ?? null;

    const unlockedBySlug = isMissionCourseComplete(resolved.unlockSlugs, args.completedCourseSlugs);
    const unlockedByCourseId = resolved.unlockCourseraCourseIds.some((id) =>
      completedCourseIdSet.has(normalizeCourseraCourseId(id)),
    );

    let status: MissionStatus;
    if (!unlockedBySlug && !unlockedByCourseId) {
      status = 'locked';
    } else if (latestEvent?.eventName === MISSION_EVENT_PASSED) {
      status = 'passed';
    } else if (latestEvent?.eventName === MISSION_EVENT_RETRY) {
      status = 'needs_retry';
    } else {
      status = 'ready';
    }

    const { result: latestResult, aiToolResultId } = parseMissionResult(
      latestEvent?.metadata ?? null,
    );

    const completedAt =
      latestEvent?.eventName === MISSION_EVENT_PASSED ? latestEvent.createdAt : null;

    return {
      ...def,
      key: eventKey,
      draftOwnerId: args.userId,
      // Strip answers/explanations — see ClientQuizQuestion.
      quizQuestions: def.quizQuestions.map((q) => ({ text: q.text, options: q.options })),
      status,
      completedAt,
      latestResult,
      aiToolResultId,
    };
  });

  // Streak: missions passed in a row from the first mission in the program,
  // stopping at the first one that is not passed. (It used to count back from
  // the LAST mission, which stayed 0 until the whole list was passed.)
  let streak = 0;
  for (const mission of missions) {
    if (mission.status !== 'passed') break;
    streak++;
  }

  // demonstratedSkills: unique skill labels from passed missions
  const skillSet = new Set<string>();
  for (const m of missions) {
    if (m.status === 'passed' && m.skillLabels) {
      for (const label of m.skillLabels) {
        skillSet.add(label);
      }
    }
  }
  const demonstratedSkills = Array.from(skillSet);

  const passedCount = missions.filter((m) => m.status === 'passed').length;
  const readyCount = missions.filter((m) => m.status === 'ready').length;
  const retryCount = missions.filter((m) => m.status === 'needs_retry').length;
  const totalMissions = resolvedMissions.length;
  const careerReadinessPct = Math.round((passedCount / totalMissions) * 100);

  return {
    programSlug: args.programSlug,
    programTitle: getProgramBySlug(args.programSlug)?.title ?? null,
    totalMissions,
    passedCount,
    readyCount,
    retryCount,
    streak,
    careerReadinessPct,
    demonstratedSkills,
    missions,
  };
}

type MissionVerdictArgs = {
  userId: string;
  programSlug: string;
  curriculumVersion: string;
  courseSlug: string;
  assignedCourseSlug: string;
  result: MissionResult;
  aiToolResultId: string | null;
};

function buildVerdictEvent(args: MissionVerdictArgs): TrackEventParams {
  const key = buildSkillMissionEventKey({
    programSlug: args.programSlug,
    curriculumVersion: args.curriculumVersion,
    missionCourseSlug: args.courseSlug,
  });
  return {
    userId: args.userId,
    eventName: args.result.verdict === 'passed' ? MISSION_EVENT_PASSED : MISSION_EVENT_RETRY,
    entityType: 'skill_checkpoint',
    entityId: key,
    sourcePage: '/member/missions',
    metadata: {
      ...args.result,
      aiToolResultId: args.aiToolResultId,
      courseSlug: args.courseSlug,
      assignedCourseSlug: args.assignedCourseSlug,
      programSlug: args.programSlug,
      curriculumVersion: args.curriculumVersion,
      recordedAt: new Date().toISOString(),
    },
  };
}

type MissionLockTx = Pick<Prisma.TransactionClient, '$executeRaw' | 'memberEvent'>;

/** Serialise attempts and verdict writes for one member and one mission.
    `$executeRaw`, never `$queryRaw`: pg_advisory_xact_lock returns void
    (lib/db/advisoryLockRawQuery.test.ts). The lock is held for the short
    reserve and commit transactions only, never across the AI call. */
async function lockMission(tx: MissionLockTx, userId: string, key: string): Promise<void> {
  const lockKey = `skill-mission:${userId}:${key}`;
  await tx.$executeRaw(Prisma.sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))
  `);
}

type PassedMission = { result: MissionResult; aiToolResultId: string | null };

function latestVerdict(tx: MissionLockTx, userId: string, key: string) {
  return tx.memberEvent.findFirst({
    where: {
      userId,
      entityType: 'skill_checkpoint',
      entityId: key,
      eventName: { in: [MISSION_EVENT_PASSED, MISSION_EVENT_RETRY] },
    },
    orderBy: { createdAt: 'desc' },
    select: { eventName: true, metadata: true, createdAt: true },
  });
}

function storedPass(latest: Awaited<ReturnType<typeof latestVerdict>>): PassedMission | null {
  if (!latest || latest.eventName !== MISSION_EVENT_PASSED) return null;
  const parsed = parseMissionResult(latest.metadata);
  return {
    result: parsed.result ?? {
      verdict: 'passed',
      coachingNote: '',
      starStory: '',
      resumeBullet: '',
      skillsUnlocked: [],
    },
    aiToolResultId: parsed.aiToolResultId,
  };
}

// Insert defaults can tie or run behind the preceding writer even when
// we acquire the lock second. Keep verdicts in
// lock order so a retry cannot hide a later pass or an explicit override.
async function appendVerdictAfter(
  tx: MissionLockTx,
  previous: { createdAt: Date } | null,
  event: TrackEventParams,
) {
  const next = await persistEvent(event, tx);
  if (previous && next.createdAt <= previous.createdAt) {
    await tx.memberEvent.update({
      where: { id: next.id },
      data: { createdAt: new Date(previous.createdAt.getTime() + 1) },
    });
  }
}

/**
 * Admin override verdict write. It can set either verdict at any time, so it
 * does not check the course gate or the attempt cap. It does take the same
 * per-mission lock as member attempts, and a pass restated over a stored pass
 * writes nothing: a second `skill_mission_passed` event would show the
 * partner a second milestone for one pass (a double click, or "Force pass" on
 * a mission the member already passed). Member attempts go through
 * `commitMissionVerdict`, which refuses to duplicate or undo a pass.
 */
export async function recordMissionResult(args: MissionVerdictArgs): Promise<void> {
  const event = buildVerdictEvent(args);
  event.metadata = { ...event.metadata, adminOverride: true };
  const key = event.entityId as string;
  await prisma.$transaction(async (tx) => {
    await lockMission(tx, args.userId, key);
    const previous = await latestVerdict(tx, args.userId, key);
    if (args.result.verdict === 'passed' && previous?.eventName === MISSION_EVENT_PASSED) return;
    await appendVerdictAfter(tx, previous, event);
  });
}

export type MissionAttemptReservation =
  | { kind: 'reserved'; alreadyPassed: boolean; submissionId: string }
  | { kind: 'cap_reached' }
  | { kind: 'unavailable' };

// Twice the evaluate route's 300s execution budget. Use one database clock
// after the lock, even when the worker and its replacement run on different hosts.
const MISSION_LEASE_MS = 10 * 60_000;

async function attemptClock(tx: Prisma.TransactionClient): Promise<Date> {
  const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  return clock.now;
}

function pendingAttempt(userId: string, key: string) {
  return {
    userId,
    entityType: 'skill_checkpoint',
    entityId: key,
    eventName: MISSION_EVENT_SUBMITTED,
    metadata: { path: ['attemptState'], equals: 'pending' },
  };
}

function attemptMetadata(args: Pick<MissionVerdictArgs,
  'courseSlug' | 'assignedCourseSlug' | 'programSlug' | 'curriculumVersion'>, attemptState: 'pending' | 'completed') {
  return {
    courseSlug: args.courseSlug,
    assignedCourseSlug: args.assignedCourseSlug,
    programSlug: args.programSlug,
    curriculumVersion: args.curriculumVersion,
    attemptState,
  };
}

/** Serialize the cap check and lease. Only explicit, expired reservations
    can be reclaimed; unmarked legacy rows count for the full daily window. */
export async function reserveMissionAttempt(args: {
  userId: string;
  programSlug: string;
  curriculumVersion: string;
  courseSlug: string;
  assignedCourseSlug: string;
  maxAttempts: number;
  sinceHours: number;
}): Promise<MissionAttemptReservation> {
  // Flattening would release the advisory lock before the cap check.
  if (!interactiveTransactionsGuaranteed()) return { kind: 'unavailable' };
  const key = buildSkillMissionEventKey({
    programSlug: args.programSlug,
    curriculumVersion: args.curriculumVersion,
    missionCourseSlug: args.courseSlug,
  });
  return prisma.$transaction(async (tx) => {
    await lockMission(tx, args.userId, key);

    const alreadyPassed = (await latestVerdict(tx, args.userId, key))?.eventName === MISSION_EVENT_PASSED;

    const now = await attemptClock(tx);
    const since = new Date(now.getTime() - args.sinceHours * 60 * 60 * 1000);
    const recent = await tx.memberEvent.count({
      where: {
        userId: args.userId,
        entityType: 'skill_checkpoint',
        entityId: key,
        eventName: MISSION_EVENT_SUBMITTED,
        createdAt: { gte: since },
      },
    });
    if (recent >= args.maxAttempts) {
      // Reap on demand. Limit both count and cleanup to the same window so
      // an older orphan can never refund a different, newer attempt.
      const reclaimed = await tx.memberEvent.deleteMany({
        where: {
          ...pendingAttempt(args.userId, key),
          createdAt: { gte: since, lte: new Date(now.getTime() - MISSION_LEASE_MS) },
        },
      });
      if (recent - reclaimed.count >= args.maxAttempts) return { kind: 'cap_reached' } as const;
    }

    const submission = await persistEvent({
      userId: args.userId,
      eventName: MISSION_EVENT_SUBMITTED,
      entityType: 'skill_checkpoint',
      entityId: key,
      sourcePage: '/member/missions',
      metadata: attemptMetadata(args, 'pending'),
    }, tx);
    // Start the lease on the same post-lock database clock as the cutoff,
    // even when an insert default uses an earlier start time or worker clock.
    await tx.memberEvent.update({ where: { id: submission.id }, data: { createdAt: now } });
    return { kind: 'reserved', alreadyPassed, submissionId: submission.id } as const;
  });
}

/** Only a pending lease is refundable. A lost commit acknowledgment may run
    this cleanup even after a successful, durable grade. */
export async function releaseMissionAttempt(args: {
  userId: string;
  missionKey: string;
  submissionId: string;
}): Promise<void> {
  if (!interactiveTransactionsGuaranteed()) throw new Error('Mission attempts require interactive transactions');
  if (!args.submissionId?.trim() || !args.userId?.trim() || !args.missionKey?.trim()) {
    throw new Error('Cannot release an unidentified mission attempt');
  }
  await prisma.$transaction(async (tx) => {
    await lockMission(tx, args.userId, args.missionKey);
    await tx.memberEvent.deleteMany({
      where: { ...pendingAttempt(args.userId, args.missionKey), id: args.submissionId },
    });
  });
}

export type MissionVerdictCommit =
  | { kind: 'expired' }
  | { kind: 'recorded'; aiToolResultId: string | null }
  | ({ kind: 'already_passed' } & PassedMission);

/** The reservation ID fences delayed workers. Make each completed grade
    durable with its verdict, including practice that keeps an earlier pass. */
export async function commitMissionVerdict(args: MissionVerdictArgs & {
  submissionId: string;
  saveArtifact?: (tx: Prisma.TransactionClient) => Promise<string | null>;
}): Promise<MissionVerdictCommit> {
  if (!interactiveTransactionsGuaranteed()) throw new Error('Mission attempts require interactive transactions');
  if (!args.submissionId?.trim()) return { kind: 'expired' };
  const key = buildSkillMissionEventKey({
    programSlug: args.programSlug,
    curriculumVersion: args.curriculumVersion,
    missionCourseSlug: args.courseSlug,
  });
  return prisma.$transaction(async (tx) => {
    await lockMission(tx, args.userId, key);
    const now = await attemptClock(tx);
    const completed = await tx.memberEvent.updateMany({
      where: {
        ...pendingAttempt(args.userId, key),
        id: args.submissionId,
        createdAt: { gt: new Date(now.getTime() - MISSION_LEASE_MS) },
      },
      // Count the trailing day from the grade, not from the start of the AI call.
      data: { metadata: attemptMetadata(args, 'completed'), createdAt: now },
    });
    if (completed.count !== 1) return { kind: 'expired' } as const;

    const previous = await latestVerdict(tx, args.userId, key);
    const stored = storedPass(previous);
    if (stored) return { kind: 'already_passed', ...stored } as const;
    const aiToolResultId = args.result.verdict === 'passed' && args.saveArtifact
      ? await args.saveArtifact(tx)
      : args.aiToolResultId;
    await appendVerdictAfter(tx, previous, buildVerdictEvent({ ...args, aiToolResultId }));
    return { kind: 'recorded', aiToolResultId } as const;
  });
}

export function getMissionDefinitionForKey(key: string): SkillMissionDefinition | null {
  return getMissionDefinitionForEventKey(key);
}
