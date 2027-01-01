/**
 * ElevenLabs integrations for WorkforceAP AI interview tools.
 *
 * Supports:
 * - Text-to-speech (existing)
 * - Conversational AI signed URL session creation
 */

const ELEVENLABS_API_URL = 'https://api.elevenlabs.io/v1';
const ELEVENLABS_SIGNED_URL_TIMEOUT_MS = 8_000;
const ELEVENLABS_TTS_TIMEOUT_MS = 10_000;
const ELEVENLABS_PROVIDER_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DEFAULT_TTS_MODEL_ID = 'eleven_flash_v2_5';

export function requireElevenLabsVoiceId(value: string): string {
  const voiceId = value.trim();
  if (!voiceId || !ELEVENLABS_PROVIDER_IDENTIFIER.test(voiceId)) {
    throw new Error('Invalid ElevenLabs voice ID');
  }
  return voiceId;
}

export const ELEVENLABS_LILLEY_BRANCH_ENV = 'ELEVENLABS_LILLEY_BRANCH_ID' as const;

/**
 * Non-2xx answer from the ElevenLabs Conversational API. Carries only the HTTP
 * status: provider bodies are never read (they can contain workspace
 * diagnostics), but callers need the status to tell "agent not found" (404)
 * apart from an outage.
 */
export class ElevenLabsApiError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`ElevenLabs Conversational API error (${status})`);
    this.name = 'ElevenLabsApiError';
    this.status = status;
  }
}

export function requireElevenLabsBranchId(
  value: string | undefined,
  environmentKey: string = ELEVENLABS_LILLEY_BRANCH_ENV,
): string {
  const branchId = value?.trim();
  if (!branchId) {
    throw new Error(`${environmentKey} is not set`);
  }
  if (!ELEVENLABS_PROVIDER_IDENTIFIER.test(branchId)) {
    throw new Error(`${environmentKey} is invalid`);
  }
  return branchId;
}

// Professional female voice — good for interviewer persona
const DEFAULT_VOICE_ID = '21m00Tcm4TlvDq8ikWAM'; // Rachel

interface ElevenLabsOptions {
  voiceId?: string;
  modelId?: string;
  stability?: number;
  similarityBoost?: number;
}

/**
 * Generate speech audio from text using ElevenLabs API.
 * Returns an ArrayBuffer of MP3 audio data.
 */
export async function generateSpeech(
  text: string,
  options: ElevenLabsOptions = {}
): Promise<ArrayBuffer> {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    throw new Error('ELEVENLABS_API_KEY is not set');
  }

  const {
    voiceId = DEFAULT_VOICE_ID,
    modelId = DEFAULT_TTS_MODEL_ID,
    stability = 0.5,
    similarityBoost = 0.75,
  } = options;
  const safeVoiceId = requireElevenLabsVoiceId(voiceId);

  const response = await fetch(
    `${ELEVENLABS_API_URL}/text-to-speech/${safeVoiceId}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'xi-api-key': apiKey,
      },
      body: JSON.stringify({
        text,
        model_id: modelId,
        voice_settings: {
          stability,
          similarity_boost: similarityBoost,
        },
      }),
      signal: AbortSignal.timeout(ELEVENLABS_TTS_TIMEOUT_MS),
    }
  );

  if (!response.ok) {
    // Provider response bodies are intentionally not surfaced or logged.
    throw new ElevenLabsApiError(response.status);
  }

  return response.arrayBuffer();
}

/**
 * Create a signed conversational session URL for ElevenLabs Conversational AI.
 * Dynamic prompt/context must be sent from the client via `Conversation.startSession({ overrides })`
 * (see `@elevenlabs/client`); appending overrides to the signed URL is not reliably applied.
 */
export async function createConversationalSession(
  agentId: string,
  options: { branchId?: string } = {},
): Promise<{
  signedUrl: string;
  expiresAt?: string;
  conversationId?: string;
}> {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) {
    throw new Error('ELEVENLABS_API_KEY is not set');
  }

  const query = new URLSearchParams({
    agent_id: agentId,
    include_conversation_id: 'true',
  });
  if (options.branchId !== undefined) {
    query.set(
      'branch_id',
      requireElevenLabsBranchId(options.branchId, 'ElevenLabs branch ID'),
    );
  }
  const url = `${ELEVENLABS_API_URL}/convai/conversation/get-signed-url?${query.toString()}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      'xi-api-key': apiKey,
    },
    signal: AbortSignal.timeout(ELEVENLABS_SIGNED_URL_TIMEOUT_MS),
  });

  if (!response.ok) {
    // Provider response bodies are intentionally not surfaced or logged. They
    // are not needed by callers and can contain workspace diagnostics.
    throw new ElevenLabsApiError(response.status);
  }

  const data = (await response.json()) as Record<string, unknown>;
  const signedUrl =
    (typeof data.signed_url === 'string' ? data.signed_url : undefined) ??
    (typeof data.signedUrl === 'string' ? data.signedUrl : undefined);
  if (!signedUrl) {
    throw new Error('ElevenLabs did not return a signed conversation URL');
  }

  const conversationId =
    (typeof data.conversation_id === 'string' ? data.conversation_id : undefined) ??
    (typeof data.conversationId === 'string' ? data.conversationId : undefined);

  const unix =
    typeof data.expires_at_unix_secs === 'number'
      ? data.expires_at_unix_secs
      : typeof data.expires_at_unix_secs === 'string'
        ? Number(data.expires_at_unix_secs)
        : NaN;

  return {
    signedUrl,
    expiresAt: Number.isFinite(unix) ? new Date(unix * 1000).toISOString() : undefined,
    ...(conversationId ? { conversationId } : {}),
  };
}

