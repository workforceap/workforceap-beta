import { after, NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getUser } from '@/lib/auth/server';
import { checkAIToolRateLimit } from '@/lib/rate-limit';
import { chatCompletion } from '@/lib/ai/groq';
import { ifAiUnconfigured } from '@/lib/ai/aiUnavailableResponse';
import { cleanSpokenLine } from '@/lib/ai/postProcess';
import {
  appendCoachMemoryToSystemPrompt,
  loadCoachMemory,
  updateCoachMemory,
  type CoachTurn,
} from '@/lib/coach/memory';
import { withApiGuc } from '@/lib/db/withRequestGuc';

const BASE_COACH_SYSTEM = `You are a WorkforceAP career coach helping members with job search, interviews, resumes, and career planning.
Be practical, warm, and concise. Ask one focused question at a time when clarifying.
Do not give medical, legal, or financial advice.`;

const MAX_MESSAGE_CHARS = 2_000;
const MAX_HISTORY_TURNS = 20;
const MAX_HISTORY_BYTES = 16 * 1024;

const historyEntrySchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().trim().min(1).max(MAX_MESSAGE_CHARS),
});

const coachChatBodySchema = z.object({
  message: z.string().trim().min(1, 'message is required').max(MAX_MESSAGE_CHARS),
  history: z.array(historyEntrySchema).max(MAX_HISTORY_TURNS).optional().default([]),
});

export const POST = withApiGuc(async (req: NextRequest) => {
  try {
    const user = await getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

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
      rawBody = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const parsed = coachChatBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.errors[0]?.message ?? 'Invalid request body' },
        { status: 400 },
      );
    }

    const { message, history } = parsed.data;
    const historyBytes = Buffer.byteLength(JSON.stringify(history), 'utf8');
    if (historyBytes > MAX_HISTORY_BYTES) {
      return NextResponse.json(
        { error: 'Conversation history is too large. Please start a new chat.' },
        { status: 400 },
      );
    }

    const memorySummary = await loadCoachMemory(user.id);
    const systemPrompt = appendCoachMemoryToSystemPrompt(BASE_COACH_SYSTEM, memorySummary);

    const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [
      { role: 'system', content: systemPrompt },
      ...history.map((entry) => ({ role: entry.role, content: entry.content })),
      { role: 'user', content: message },
    ];

    const raw = await chatCompletion(messages, { maxTokens: 600, temperature: 0.6 });
    const reply = cleanSpokenLine(
      raw ?? 'I am having trouble responding right now. Please try again in a moment.',
    );

    // Server-owned memory only: never persist client-forged assistant turns from
    // `body.history` into rolling CoachMemory. Run inside `after()` so Vercel
    // does not freeze mid-write.
    if (raw) {
      const serverOwnedTurns: CoachTurn[] = [
        { role: 'user', text: message },
        { role: 'agent', text: reply },
      ];
      after(() =>
        updateCoachMemory({ userId: user.id, recentTurns: serverOwnedTurns }).catch((err) => {
          console.error('[coach/chat] memory update failed:', err);
        }),
      );
    }

    return NextResponse.json({ reply });
  } catch (error) {
    console.error('/coach/chat:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});
