import { NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/server';
import { denyUnlessMemberAiSelfServe } from '@/lib/auth/requireMemberAiAccess';
import { checkAIToolRateLimit } from '@/lib/rate-limit';
import { chatCompletion } from '@/lib/ai/groq';
import { ifAiUnconfigured } from '@/lib/ai/aiUnavailableResponse';
import { loadCoachContextBlock } from '@/lib/ai/coachContextBlock';
import { getInterviewSession } from '../_sessionStore';
import {
  interviewResultsResponseSchema,
  interviewSessionIdSchema,
} from '@/lib/validation/aiInterview';
import { withApiGuc } from '@/lib/db/withRequestGuc';

const CATEGORIES = ['communication', 'leadership', 'problem_solving', 'teamwork', 'adaptability'] as const;

async function _GET(request: Request) {
  try {
    const user = await getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const denied = await denyUnlessMemberAiSelfServe(user.id);
    if (denied) return denied;

    const unconfigured = ifAiUnconfigured();
    if (unconfigured) return unconfigured;

    const { success: withinLimit } = await checkAIToolRateLimit(user.id);
    if (!withinLimit) {
      return NextResponse.json(
        { error: 'Rate limit exceeded. Please try again in a few minutes.' },
        { status: 429 },
      );
    }

    const { searchParams } = new URL(request.url);
    const rawSessionId = searchParams.get('sessionId');
    const sessionIdParsed = interviewSessionIdSchema.safeParse(rawSessionId);
    if (!sessionIdParsed.success) {
      return NextResponse.json({ error: 'Valid sessionId is required' }, { status: 400 });
    }
    const sessionId = sessionIdParsed.data;

    const session = await getInterviewSession(sessionId);
    if (!session || session.userId !== user.id) {
      return NextResponse.json({ error: 'Interview session not found' }, { status: 404 });
    }

    const systemPrompt = `You are a career coach reviewing a mock interview. Provide constructive feedback and scores. Use the candidate context below to make your encouragement and improvement tips specific to their goals and situation — be warm and never discouraging.${await loadCoachContextBlock(user.id)}

Return ONLY a JSON object with these exact keys:
- "overallScore": number 0-100
- "categories": array of objects with "name" (one of ${CATEGORIES.join(', ')}), "score" (0-100), "feedback" (1-2 sentences)
- "strengths": array of 2-3 strings
- "improvements": array of 3-5 specific actionable tips
- "summary": 2-3 sentence overall summary`;

    const history = session.responses
      .map((r, i) => `Q${i + 1}: ${r.question}\nA${i + 1}: ${r.answer}`)
      .join('\n\n');

    const userPrompt = `Review this mock interview and provide scores and feedback:\n\n${history}`;

    const raw = await chatCompletion(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      { maxTokens: 2000, temperature: 0.6 },
    );

    if (!raw) {
      return NextResponse.json(
        { error: 'Interview feedback is temporarily unavailable. Please retry in a moment.', code: 'coach_unavailable' },
        { status: 503 },
      );
    }

    let parsed: {
      overallScore: number;
      categories: Array<{ name: string; score: number; feedback: string }>;
      strengths: string[];
      improvements: string[];
      summary: string;
    };

    try {
      const jsonStr = raw.match(/\{[\s\S]*\}/)?.[0] || raw;
      const rawParsed = JSON.parse(jsonStr);
      const validated = interviewResultsResponseSchema.safeParse(rawParsed);
      if (!validated.success) {
        return NextResponse.json(
          { error: 'Interview feedback could not be parsed. Please retry in a moment.', code: 'coach_unavailable' },
          { status: 503 },
        );
      }
      parsed = validated.data;
    } catch {
      return NextResponse.json(
        { error: 'Interview feedback could not be parsed. Please retry in a moment.', code: 'coach_unavailable' },
        { status: 503 },
      );
    }

    return NextResponse.json({
      sessionId,
      summary: parsed.summary,
      overallScore: parsed.overallScore,
      categories: parsed.categories,
      strengths: parsed.strengths,
      improvements: parsed.improvements,
      questionsAnswered: session.responses.length,
      completedAt: session.completedAt ?? new Date().toISOString(),
    });
  } catch (error) {
    console.error('/ai/interview/results:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export const GET = withApiGuc(_GET);
