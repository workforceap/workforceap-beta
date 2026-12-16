import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getUser } from '@/lib/auth/server';
import { withApiGuc } from '@/lib/db/withRequestGuc';
import { checkSkillMissionAccess } from '@/lib/member/skillMissionAccess';

/* Grades a single quiz answer so the mission modal can show instant
   feedback without correctIndex/explanation ever shipping in the page
   payload. No LLM involved — cheap, but still auth + enrollment gated.
   Revealing the explanation (and implicitly the right answer) AFTER the
   student commits to an answer is the intended learning UX. */

const bodySchema = z.object({
  missionKey: z.string().min(1).max(300),
  questionIndex: z.number().int().min(0).max(2),
  selectedIndex: z.number().int().min(0).max(3),
});

export const POST = withApiGuc(
  async (
    request: NextRequest,
    context: { params: Promise<{ courseSlug: string }> }
  ) => {
    try {
      const user = await getUser();
      if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

      let rawBody: unknown;
      try {
        rawBody = await request.json();
      } catch {
        return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
      }
      const parsed = bodySchema.safeParse(rawBody);
      if (!parsed.success) {
        return NextResponse.json(
          { error: parsed.error.errors[0]?.message ?? 'Validation failed' },
          { status: 400 }
        );
      }

      const { courseSlug } = await context.params;
      const access = await checkSkillMissionAccess(user.id, courseSlug, parsed.data.missionKey);
      if (access.code === 'not_enrolled') {
        return NextResponse.json({ error: 'Not enrolled in a program', code: access.code }, { status: 403 });
      }
      if (access.code === 'mission_not_found') {
        return NextResponse.json({ error: 'Mission not found', code: access.code }, { status: 404 });
      }
      if (access.code === 'course_incomplete') {
        return NextResponse.json(
          { error: 'Course completion has not been verified.', code: access.code },
          { status: 403 },
        );
      }
      const missionDef = access.resolvedMission.definition;

      const question = missionDef.quizQuestions[parsed.data.questionIndex];
      if (!question) {
        return NextResponse.json({ error: 'Question not found' }, { status: 404 });
      }

      return NextResponse.json({
        correct: question.correctIndex === parsed.data.selectedIndex,
        correctIndex: question.correctIndex,
        explanation: question.explanation,
      });
    } catch (err) {
      console.error('[skill-missions/quiz-check] error:', err instanceof Error ? err.message : err);
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }
  }
);
