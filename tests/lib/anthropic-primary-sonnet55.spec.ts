// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  anthropicCreate: vi.fn(),
  groqCreate: vi.fn(),
  groqList: vi.fn(),
  geminiChat: vi.fn(),
}));

vi.mock('@anthropic-ai/sdk', () => ({
  default: class MockAnthropic {
    messages = { create: mocks.anthropicCreate };
  },
}));

vi.mock('groq-sdk', () => ({
  default: class MockGroq {
    chat = { completions: { create: mocks.groqCreate } };
    models = { list: mocks.groqList };
  },
}));

vi.mock('@/lib/ai/geminiChat', () => ({
  geminiChat: mocks.geminiChat,
  isGeminiConfigured: () => Boolean(process.env.GEMINI_API_KEY),
}));

describe('Anthropic-first routing and Claude Sonnet 5.5 compatibility', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test');
    vi.stubEnv('GROQ_API_KEY', 'gsk-test');
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('ANTHROPIC_MODEL', '');
    vi.stubEnv('AI_PRIMARY_PROVIDER', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('resolves safe Anthropic models defaulting to claude-sonnet-4-6 and allowing claude-sonnet-5-5', async () => {
    const health = await import('@/lib/ai/providerHealth');
    expect(health.DEFAULT_ANTHROPIC_MODEL).toBe('claude-sonnet-4-6');
    expect(health.CLAUDE_SONNET_55_MODEL).toBe('claude-sonnet-5-5');
    expect(health.resolveSafeAnthropicModel(undefined)).toBe('claude-sonnet-4-6');
    expect(health.resolveSafeAnthropicModel('claude-sonnet-5-5')).toBe('claude-sonnet-5-5');
    expect(health.resolveSafeAnthropicModel('gpt-5;drop')).toBe('claude-sonnet-4-6');
  });

  it('omits sampling params for adaptive-thinking Claude models', async () => {
    const health = await import('@/lib/ai/providerHealth');
    expect(health.supportsAnthropicSamplingParams('claude-sonnet-5-5')).toBe(false);
    expect(health.supportsAnthropicSamplingParams('claude-sonnet-5-5-20260928')).toBe(false);
    expect(health.supportsAnthropicSamplingParams('claude-opus-4-7')).toBe(false);
    expect(health.supportsAnthropicSamplingParams('claude-mythos-preview')).toBe(false);
    expect(health.supportsAnthropicSamplingParams('claude-sonnet-4-6')).toBe(true);
    expect(health.supportsAnthropicSamplingParams('claude-haiku-4-5')).toBe(true);
  });

  it('extracts text past leading thinking blocks', async () => {
    const health = await import('@/lib/ai/providerHealth');
    expect(
      health.extractAnthropicText([
        { type: 'thinking', thinking: 'internal reasoning', signature: 'sig-1' } as never,
        { type: 'text', text: 'Final answer' },
      ]),
    ).toBe('Final answer');
    expect(health.extractAnthropicText([{ type: 'thinking' }])).toBeNull();
  });

  it('routes chatCompletion to Anthropic first and does not call Groq when Anthropic succeeds', async () => {
    mocks.anthropicCreate.mockResolvedValue({
      content: [
        { type: 'thinking', thinking: 'pondering', signature: 'sig' },
        { type: 'text', text: 'Hello from Anthropic' },
      ],
    });
    const { chatCompletion } = await import('@/lib/ai/groq');

    const reply = await chatCompletion(
      [
        { role: 'system', content: 'Be helpful' },
        { role: 'user', content: 'Hi' },
      ],
      { maxTokens: 500, temperature: 0.7 },
    );

    expect(reply).toBe('Hello from Anthropic');
    expect(mocks.anthropicCreate).toHaveBeenCalledOnce();
    expect(mocks.anthropicCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        model: 'claude-sonnet-4-6',
        temperature: 0.7,
      }),
    );
    expect(mocks.groqCreate).not.toHaveBeenCalled();
  });

  it('omits temperature and extracts text past thinking blocks on claude-sonnet-5-5', async () => {
    vi.stubEnv('ANTHROPIC_MODEL', 'claude-sonnet-5-5');
    mocks.anthropicCreate.mockResolvedValue({
      content: [
        { type: 'thinking', thinking: 'deep plan', signature: 'sig' },
        { type: 'text', text: 'Sonnet 5.5 reply' },
      ],
    });
    const { claudeChat } = await import('@/lib/ai/anthropicChat');
    const { chatCompletion } = await import('@/lib/ai/groq');

    expect(await claudeChat('System', 'User', { temperature: 0.6 })).toBe('Sonnet 5.5 reply');
    expect(await chatCompletion([{ role: 'user', content: 'User' }], { temperature: 0.7 })).toBe('Sonnet 5.5 reply');

    for (const [payload] of mocks.anthropicCreate.mock.calls) {
      expect(payload.model).toBe('claude-sonnet-5-5');
      expect('temperature' in payload).toBe(false);
    }
  });

  it('reports anthropic first in getAIProviderHealth with resolved ANTHROPIC_MODEL', async () => {
    const health = await import('@/lib/ai/providerHealth');
    const rows = health.getAIProviderHealth({
      ANTHROPIC_API_KEY: 'sk-ant-test',
      ANTHROPIC_MODEL: 'claude-sonnet-5-5',
      GROQ_API_KEY: 'gsk-test',
    });
    expect(rows[0]).toMatchObject({
      provider: 'anthropic',
      configured: true,
      status: 'healthy',
      detail: 'claude-sonnet-5-5',
    });
    expect(rows[1].provider).toBe('groq');
  });
});
