// @vitest-environment node
/**
 * POST /api/ai/interview-voice spends ElevenLabs TTS. Unsigned is 401.
 * Over-quota is 429 before parse. Missing text / over-2000 is 400.
 * Missing ELEVENLABS_API_KEY is 503 before generateSpeech. A body voiceId
 * is forwarded. Provider throws still 500.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  denyMemberAi: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  generateSpeech: vi.fn(),
  requireElevenLabsVoiceId: vi.fn((value: string) => value.trim()),
}));

vi.mock('next/server', () => {
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextResponse: MockNextResponse };
});

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

// Who may use the tool is covered in tests/lib/member-ai-self-serve.spec.ts.
vi.mock('@/lib/auth/requireMemberAiAccess', () => ({
  denyUnlessMemberAiSelfServe: h.denyMemberAi,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

vi.mock('@/lib/ai/elevenlabs', () => ({
  generateSpeech: h.generateSpeech,
  requireElevenLabsVoiceId: h.requireElevenLabsVoiceId,
  ElevenLabsApiError: class ElevenLabsApiError extends Error {
    readonly status: number;
    constructor(status: number) {
      super(`ElevenLabs Conversational API error (${status})`);
      this.status = status;
    }
  },
}));

const { POST } = await import('@/app/api/ai/interview-voice/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const AUDIO = new Uint8Array([1, 2, 3, 4]).buffer;

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/interview-voice', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/ai/interview-voice leftover gates', () => {
  const previousKey = process.env.ELEVENLABS_API_KEY;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ELEVENLABS_API_KEY = 'test-elevenlabs-key';
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.denyMemberAi.mockResolvedValue(null);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.generateSpeech.mockResolvedValue(AUDIO);
  });

  afterEach(() => {
    if (previousKey === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = previousKey;
  });

  it('returns 401 before rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ text: 'Tell me about a ticket backlog.' }) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.generateSpeech).not.toHaveBeenCalled();
  });

  it('stops at a member-access refusal before quota or spend', async () => {
    h.denyMemberAi.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
    );
    const res = await POST(postRequest({ text: 'Tell me about a ticket backlog.' }) as never);
    expect(res.status).toBe(403);
    expect(h.denyMemberAi).toHaveBeenCalledWith(USER_ID);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.generateSpeech).not.toHaveBeenCalled();
  });

  it('returns 429 before parse when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest({ text: 'Tell me about a ticket backlog.' }) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded. Please try again later.' });
    expect(h.generateSpeech).not.toHaveBeenCalled();
  });

  it('returns 400 when text is missing', async () => {
    const res = await POST(postRequest({ voiceId: 'voice-1' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Text is required and must be under 2000 characters' });
    expect(h.generateSpeech).not.toHaveBeenCalled();
  });

  it('returns 400 when text is over 2000 characters', async () => {
    const res = await POST(postRequest({ text: 'a'.repeat(2001) }) as never);
    expect(res.status).toBe(400);
    expect(h.generateSpeech).not.toHaveBeenCalled();
  });

  it('returns 503 before generateSpeech when ELEVENLABS_API_KEY is unset', async () => {
    delete process.env.ELEVENLABS_API_KEY;
    const res = await POST(postRequest({ text: 'Tell me about a ticket backlog.' }) as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'ElevenLabs API key not configured' });
    expect(h.generateSpeech).not.toHaveBeenCalled();
  });

  it('forwards a body voiceId and returns audio/mpeg with no-store', async () => {
    const res = await POST(
      postRequest({ text: 'Tell me about a ticket backlog.', voiceId: 'voice-clinic' }) as never,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/mpeg');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(h.generateSpeech).toHaveBeenCalledWith('Tell me about a ticket backlog.', { voiceId: 'voice-clinic' });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(USER_ID);
  });

  it('forwards voiceId as undefined when the body omits it', async () => {
    const res = await POST(postRequest({ text: 'Tell me about a ticket backlog.' }) as never);
    expect(res.status).toBe(200);
    expect(h.generateSpeech).toHaveBeenCalledWith('Tell me about a ticket backlog.', { voiceId: undefined });
  });

  it('returns 500 when generateSpeech throws', async () => {
    h.generateSpeech.mockRejectedValue(new Error('provider down'));
    const res = await POST(postRequest({ text: 'Tell me about a ticket backlog.' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
