// @vitest-environment node
/**
 * POST /api/ai/interview-voice spends ElevenLabs quota. Unsigned is 401.
 * Over-quota is 429 before parse. Missing API key is 503 without calling
 * generateSpeech. Oversized text is 400.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  checkAIToolRateLimit: vi.fn(),
  generateSpeech: vi.fn(),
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

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

vi.mock('@/lib/ai/elevenlabs', () => ({
  generateSpeech: h.generateSpeech,
}));

const { POST } = await import('@/app/api/ai/interview-voice/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const PREV_KEY = process.env.ELEVENLABS_API_KEY;

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/ai/interview-voice', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/ai/interview-voice', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.ELEVENLABS_API_KEY = 'test-elevenlabs-key';
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.generateSpeech.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer);
  });

  afterEach(() => {
    if (PREV_KEY === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = PREV_KEY;
  });

  it('returns 401 before rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest({ text: 'Tell me about yourself.' }) as never);
    expect(res.status).toBe(401);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.generateSpeech).not.toHaveBeenCalled();
  });

  it('returns 429 before parse when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest({ text: 'Tell me about yourself.' }) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: 'Rate limit exceeded. Please try again later.',
    });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.generateSpeech).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without calling ElevenLabs', async () => {
    const res = await POST(
      new Request('http://localhost/api/ai/interview-voice', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      }) as never,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON body' });
    expect(h.generateSpeech).not.toHaveBeenCalled();
  });

  it('returns 400 when text is missing', async () => {
    const res = await POST(postRequest({ voiceId: 'abc' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Text is required and must be under 2000 characters',
    });
    expect(h.generateSpeech).not.toHaveBeenCalled();
  });

  it('returns 400 when text is over 2000 characters', async () => {
    const res = await POST(postRequest({ text: 'a'.repeat(2001) }) as never);
    expect(res.status).toBe(400);
    expect(h.generateSpeech).not.toHaveBeenCalled();
  });

  it('returns 503 when the ElevenLabs key is unset, without calling generateSpeech', async () => {
    delete process.env.ELEVENLABS_API_KEY;
    const res = await POST(postRequest({ text: 'Tell me about yourself.' }) as never);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'ElevenLabs API key not configured' });
    expect(h.generateSpeech).not.toHaveBeenCalled();
  });

  it('returns audio/mpeg and forwards text plus optional voiceId', async () => {
    const res = await POST(
      postRequest({ text: 'Tell me about yourself.', voiceId: 'voice-custom' }) as never,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/mpeg');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(h.generateSpeech).toHaveBeenCalledWith('Tell me about yourself.', {
      voiceId: 'voice-custom',
    });
    expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from([1, 2, 3]));
  });

  it('returns 500 when generateSpeech throws', async () => {
    h.generateSpeech.mockRejectedValue(new Error('upstream down'));
    const res = await POST(postRequest({ text: 'Tell me about yourself.' }) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
