import { NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/server';
import { denyUnlessMemberAiSelfServe } from '@/lib/auth/requireMemberAiAccess';
import { checkAIToolRateLimit } from '@/lib/rate-limit';
import { chatCompletion } from '@/lib/ai/groq';
import { ifAiUnconfigured } from '@/lib/ai/aiUnavailableResponse';
import { loadCoachContextBlock } from '@/lib/ai/coachContextBlock';
import { getInterviewSession, saveInterviewSession } from '../_sessionStore';
import {
  interviewAnswerRequestSchema,
  interviewResponseSchema,
} from '@/lib/validation/aiInterview';
import { withApiGuc } from '@/lib/db/withRequestGuc';

const MAX_QUESTIONS = 5;

async function _POST(request: Request) {
  try {
    const user = await getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const denied = await denyUnlessMemberAiSelfServe(user.id);
    if (denied) return denied;

    const unconfigured = ifAiUnconfigured();
    if (unconfigured) return unconfigured;

    const { success } = await checkAIToolRateLimit(user.id);
    if (!success) {
      return NextResponse.json(
        { error: 'Rate limit exceeded. Please try again in a few minutes.' },
        { status: 429 },
      );
    }

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const reqParsed = interviewAnswerRequestSchema.safeParse(rawBody);
    if (!reqParsed.success) {
      return NextResponse.json(
        { error: reqParsed.error.errors[0]?.message ?? 'Invalid request body' },
        { status: 400 },
      );
    }
    const { sessionId, answer } = reqParsed.data;

    const session = await getInterviewSession(sessionId);
    if (!session || session.userId !== user.id) {
      return NextResponse.json({ error: 'Interview session not found' }, { status: 404 });
    }

    if (session.completedAt) {
      return NextResponse.json({ error: 'Interview already completed', complete: true }, { status: 409 });
    }

    const currentQuestion = session.questions[session.questions.length - 1];
    const nextResponses = [...session.responses, { question: currentQuestion.question, answer }];
    const isComplete = session.questions.length >= MAX_QUESTIONS;

    if (isComplete) {
      await saveInterviewSession(sessionId, {
        ...session,
        responses: nextResponses,
        completedAt: new Date().toISOString(),
      });
      return NextResponse.json({
        sessionId,
        complete: true,
        message: "Great work! You've completed the mock interview. View your results to see personalized feedback.",
        questionsAnswered: nextResponses.length,
      });
    }

    const systemPrompt = `You are a career coach conducting a mock behavioral interview. Based on the conversation so far, ask ONE concise follow-up question. Use the candidate context below to keep questions relevant to their target role, but do NOT reference sensitive personal barriers in the question itself.${await loadCoachContextBlock(user.id)}

Return ONLY a JSON object with these exact keys:
- "question": the next interview question
- "type": "behavioral"
- "category": one of [communication, leadership, problem_solving, teamwork, adaptability]`;

    const history = nextResponses
      .map((r, i) => `Q${i + 1}: ${r.question}\nA${i + 1}: ${r.answer}`)
      .join('\n\n');

    const userPrompt = `Interview history:\n\n${history}\n\nAsk the next question (question ${session.questions.length + 1} of ${MAX_QUESTIONS}).`;

    const raw = await chatCompletion(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      { maxTokens: 800, temperature: 0.7 },
    );

    if (!raw) {
      return NextResponse.json({ error: 'We could not generate the next question. Please try again.' }, { status: 503 });
    }

    let parsed: {
      question: string;
      type: string;
      category: string;
    };
    try {
      const jsonStr = raw.match(/\{[\s\S]*\}/)?.[0] || raw;
      const rawParsed = JSON.parse(jsonStr);
      const validated = interviewResponseSchema.safeParse(rawParsed);
      if (validated.success) {
        parsed = validated.data;
      } else {
        parsed = {
          question: raw.slice(0, 300),
          type: 'behavioral',
          category: 'communication',
        };
      }
    } catch {
      parsed = {
        question: raw.slice(0, 300),
        type: 'behavioral',
        category: 'communication',
      };
    }

    await saveInterviewSession(sessionId, {
      ...session,
      responses: nextResponses,
      questions: [...session.questions, { question: parsed.question, type: parsed.type }],
    });

    return NextResponse.json({
      sessionId,
      complete: false,
      question: parsed.question,
      type: parsed.type,
      category: parsed.category,
      questionsAnswered: nextResponses.length,
      totalQuestions: MAX_QUESTIONS,
    });
  } catch (error) {
    console.error('/ai/interview/response:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export const POST = withApiGuc(_POST);
