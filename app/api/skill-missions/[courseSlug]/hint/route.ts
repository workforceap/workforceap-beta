import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  currentOrganizationEnrollments,
  resolveProgressBackedProgramSlug,
} from '@/lib/member/currentOrganizationEnrollments';
import { getUser } from '@/lib/auth/server';
import { withApiGuc } from '@/lib/db/withRequestGuc';
import { prisma } from '@/lib/db/prisma';
import { getSubjectOrganizationId } from '@/lib/tenant/organization';
import { withTenantScope } from '@/lib/tenant/withTenantScope';
import { checkAIToolRateLimit } from '@/lib/rate-limit';
import { persistEvent } from '@/lib/events/track';
import {
  buildSkillMissionEventKey,
  isCurriculumVersionMismatch,
  parseSkillMissionEventKey,
  resolveSkillMissionAssignment,
  resolveSkillMissionForCurriculum,
} from '@/lib/member/skillMissionCurriculum';
import { isSkillMissionCourseUnlocked } from '@/lib/member/skillMissionCompletion';
import { generateSkillMissionHint } from '@/lib/ai/skillMissionHint';

const MAX_HINTS_PER_MISSION_PER_DAY = 3;
const HINT_ENTITY_TYPE = 'skill_mission_hint';
const HINT_EVENT_NAME = 'skill_mission_hint_requested';

const bodySchema = z.object({
  missionKey: z.string().min(1).max(300),
  scenarioDraft: z.string().max(4_000).optional().default(''),
});

/**
 * POST /api/skill-missions/[courseSlug]/hint
 *
 * Adaptive pre-submission coaching hint. Does NOT consume a submission attempt,
 * does NOT pass the mission, does NOT reveal quiz answers, and caps at 3 hints
 * per mission per 24 hours.
 */
export const POST = withApiGuc(
  async (
    request: NextRequest,
    context: { params: Promise<{ courseSlug: string }> },
  ) => {
    try {
      const user = await getUser();
      if (!user) return NextResponse.json({ ok: false, error: 'Unauthorized', code: 'unauthorized' }, { status: 401 });

      const { success: withinLimit } = await checkAIToolRateLimit(user.id);
      if (!withinLimit) {
        return NextResponse.json(
          { ok: false, error: 'Rate limit exceeded. Please try again in a few minutes.', code: 'rate_limited' },
          { status: 429 },
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await request.json();
      } catch {
        return NextResponse.json({ ok: false, error: 'Invalid JSON', code: 'invalid_request' }, { status: 400 });
      }
      const parsed = bodySchema.safeParse(rawBody);
      if (!parsed.success) {
        return NextResponse.json(
          { ok: false, error: parsed.error.errors[0]?.message ?? 'Invalid request', code: 'invalid_request' },
          { status: 400 },
        );
      }

      const { missionKey, scenarioDraft } = parsed.data;
      const requestedMission = parseSkillMissionEventKey(missionKey);
      if (!requestedMission) {
        return NextResponse.json({ ok: false, error: 'Mission not found', code: 'mission_not_found' }, { status: 404 });
      }

      const { courseSlug } = await context.params;
      const orgId = await getSubjectOrganizationId(user.id).catch(() => null);
      if (!orgId) {
        return NextResponse.json(
          { ok: false, error: 'You must be enrolled in a program to request a coaching hint.', code: 'not_enrolled' },
          { status: 403 },
        );
      }
      const dbUser = await withTenantScope(orgId, (db) => db.user.findUnique({
        where: { id: user.id },
        select: {
          organizationId: true,
          enrolledProgram: true,
          courseEnrollments: {
            select: { organizationId: true, programSlug: true, curriculumVersion: true, isPrimary: true },
            orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
          },
          courseProgress: {
            take: 5,
            orderBy: [{ lastActivityAt: 'desc' }, { lastUpdatedAt: 'desc' }],
            select: { programSlug: true },
          },
          courseraCourseProgress: {
            where: { isRemovedFromProgram: false },
            take: 5,
            orderBy: [{ lastActivityTime: 'desc' }, { lastSyncedAt: 'desc' }],
            select: { organizationId: true, programSlug: true, isRemovedFromProgram: true },
          },
        },
      }));

      const { enrolledProgram, enrollments } = currentOrganizationEnrollments(dbUser);
      const assignment = dbUser?.organizationId === orgId
        ? resolveSkillMissionAssignment({
            enrolledProgram,
            enrollments,
            requestedProgramSlug: requestedMission.programSlug,
            progressProgramSlug: resolveProgressBackedProgramSlug(dbUser),
          })
        : null;
      if (!assignment) {
        return NextResponse.json(
          { ok: false, error: 'You must be enrolled in a program to request a coaching hint.', code: 'not_enrolled' },
          { status: 403 },
        );
      }

      const { programSlug, curriculumVersion } = assignment;
      if (isCurriculumVersionMismatch({ requested: requestedMission, assignment, routeCourseSlug: courseSlug })) {
        return NextResponse.json(
          { ok: false, error: 'Your program curriculum was updated. Reload this page to continue.', code: 'curriculum_version_mismatch' },
          { status: 409 },
        );
      }

      const resolvedMission = resolveSkillMissionForCurriculum({
        programSlug,
        curriculumVersion,
        missionCourseSlug: courseSlug,
      });
      const expectedMissionKey = resolvedMission
        ? buildSkillMissionEventKey({
            programSlug,
            curriculumVersion,
            missionCourseSlug: resolvedMission.definition.courseSlug,
          })
        : null;
      if (!resolvedMission || expectedMissionKey !== missionKey) {
        return NextResponse.json({ ok: false, error: 'Mission not found', code: 'mission_not_found' }, { status: 404 });
      }

      const unlocked = await isSkillMissionCourseUnlocked({
        userId: user.id,
        organizationId: orgId,
        programSlug,
        resolvedMission,
        userEmail: user.email ?? null,
        allowB4BFallback: true,
        b4bTimeoutMs: 800,
      });
      if (!unlocked) {
        return NextResponse.json(
          { ok: false, error: 'Complete this course before requesting a coaching hint.', code: 'course_incomplete' },
          { status: 403 },
        );
      }

      const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const usedToday = await prisma.memberEvent.count({
        where: {
          userId: user.id,
          eventName: HINT_EVENT_NAME,
          entityType: HINT_ENTITY_TYPE,
          entityId: missionKey,
          createdAt: { gte: dayAgo },
        },
      });
      if (usedToday >= MAX_HINTS_PER_MISSION_PER_DAY) {
        return NextResponse.json(
          {
            ok: false,
            error: `You have used all ${MAX_HINTS_PER_MISSION_PER_DAY} coaching hints for this mission today. Try submitting your draft or come back tomorrow.`,
            code: 'rate_limited',
          },
          { status: 429 },
        );
      }

      const def = resolvedMission.definition;
      const hintResult = await generateSkillMissionHint({
        courseTitle: def.courseTitle,
        skillLabels: def.skillLabels,
        scenarioPrompt: def.scenarioPrompt,
        evidenceHint: def.evidenceHint,
        scenarioDraft,
      });

      await persistEvent(
        {
          userId: user.id,
          eventName: HINT_EVENT_NAME,
          entityType: HINT_ENTITY_TYPE,
          entityId: missionKey,
          metadata: {
            programSlug,
            courseSlug: def.courseSlug,
            generatedBy: hintResult.generatedBy,
          },
        },
        prisma,
      ).catch(() => {});

      return NextResponse.json({
        ok: true,
        hint: hintResult.hint,
        focusSkills: hintResult.focusSkills,
        checklist: hintResult.checklist,
        remainingHintsToday: Math.max(0, MAX_HINTS_PER_MISSION_PER_DAY - usedToday - 1),
        generatedBy: hintResult.generatedBy,
      });
    } catch (err) {
      console.error('[skill-missions/hint] error:', err instanceof Error ? err.message : err);
      return NextResponse.json(
        { ok: false, error: 'Could not load a coaching hint right now.', code: 'server_error' },
        { status: 500 },
      );
    }
  },
);
