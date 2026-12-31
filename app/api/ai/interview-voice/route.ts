import { NextRequest, NextResponse } from 'next/server';
import { getUser } from '@/lib/auth/server';
import { denyUnlessMemberAiSelfServe } from '@/lib/auth/requireMemberAiAccess';
import { checkAIToolRateLimit } from '@/lib/rate-limit';
import {
  ElevenLabsApiError,
  generateSpeech,
  requireElevenLabsVoiceId,
} from '@/lib/ai/elevenlabs';

/**
 * POST /api/ai/interview-voice
 *
 * Generate AI interviewer voice audio using ElevenLabs.
 * Used by the Interview Simulator for text-to-speech.
 *
 * Body: { text: string, voiceId?: string }
 * Returns: audio/mpeg stream
 */
export async function POST(req: NextRequest) {
  try {
    const user = await getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const denied = await denyUnlessMemberAiSelfServe(user.id);
    if (denied) return denied;

    const { success: withinLimit } = await checkAIToolRateLimit(user.id);
    if (!withinLimit) {
      return NextResponse.json(
        { error: 'Rate limit exceeded. Please try again later.' },
        { status: 429 }
      );
    }

    const body: unknown = await req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const { text, voiceId } = body as { text?: unknown; voiceId?: unknown };

    if (!text || typeof text !== 'string' || text.length > 2000) {
      return NextResponse.json(
        { error: 'Text is required and must be under 2000 characters' },
        { status: 400 }
      );
    }

    let safeVoiceId: string | undefined;
    if (voiceId !== undefined) {
      if (typeof voiceId !== 'string') {
        return NextResponse.json({ error: 'Invalid voiceId' }, { status: 400 });
      }
      try {
        safeVoiceId = requireElevenLabsVoiceId(voiceId);
      } catch {
        return NextResponse.json({ error: 'Invalid voiceId' }, { status: 400 });
      }
    }

    if (!process.env.ELEVENLABS_API_KEY) {
      return NextResponse.json(
        { error: 'ElevenLabs API key not configured' },
        { status: 503 }
      );
    }

    const audioBuffer = await generateSpeech(text, {
      voiceId: safeVoiceId,
    });

    return new NextResponse(audioBuffer, {
      headers: {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    if (err instanceof ElevenLabsApiError) {
      console.error(`[interview-voice] ElevenLabs error (${err.status})`);
      return NextResponse.json(
        { error: 'Voice synthesis temporarily unavailable' },
        { status: 502 }
      );
    }
    console.error('[interview-voice] Error:', err);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
