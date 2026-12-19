/**
 * Unified AI provider constants, Groq fast-fail circuit breaker, and
 * non-secret provider health snapshot for diagnostics/admin cockpit.
 *
 * Client-safe: reads process.env only when invoked; contains zero secrets.
 */

export const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-4-5' as const;
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash' as const;
export const GROQ_MAX_ATTEMPTS = 2;
export const GROQ_CALL_TIMEOUT_MS = 4_000;
export const GROQ_CIRCUIT_OPEN_MS = 30_000;
const GROQ_FAILURE_THRESHOLD = 2;

const GEMINI_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function isValidGeminiModel(value: string | undefined | null): value is string {
  return typeof value === 'string' && GEMINI_MODEL_RE.test(value.trim());
}

export function resolveSafeGeminiModel(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (trimmed && isValidGeminiModel(trimmed)) return trimmed;
  return DEFAULT_GEMINI_MODEL;
}

export type CircuitState = 'closed' | 'open';

type GroqBreaker = {
  consecutiveFailures: number;
  openedAtMs: number | null;
  lastErrorKind: string | null;
  lastSuccessAtMs: number | null;
};

const groqBreaker: GroqBreaker = {
  consecutiveFailures: 0,
  openedAtMs: null,
  lastErrorKind: null,
  lastSuccessAtMs: null,
};

function classifyGroqError(err: unknown): { kind: string; tripImmediately: boolean } {
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b401\b|\b403\b|unauthorized|invalid_api_key/i.test(msg)) {
    return { kind: 'auth', tripImmediately: true };
  }
  if (/\b429\b|rate[_ -]?limit/i.test(msg)) {
    return { kind: 'rate_limited', tripImmediately: true };
  }
  if (/timeout|timed out|abort/i.test(msg)) {
    return { kind: 'timeout', tripImmediately: true };
  }
  if (/\b5\d\d\b|overloaded|service unavailable/i.test(msg)) {
    return { kind: 'upstream_5xx', tripImmediately: true };
  }
  if (/model_not_found|does not exist/i.test(msg)) {
    return { kind: 'model_not_found', tripImmediately: false };
  }
  return { kind: 'error', tripImmediately: false };
}

export function isGroqCircuitOpen(nowMs: number = Date.now()): boolean {
  if (groqBreaker.openedAtMs === null) return false;
  if (nowMs - groqBreaker.openedAtMs >= GROQ_CIRCUIT_OPEN_MS) {
    groqBreaker.openedAtMs = null;
    groqBreaker.consecutiveFailures = 0;
    return false;
  }
  return true;
}

export function recordGroqSuccess(nowMs: number = Date.now()): void {
  groqBreaker.consecutiveFailures = 0;
  groqBreaker.openedAtMs = null;
  groqBreaker.lastErrorKind = null;
  groqBreaker.lastSuccessAtMs = nowMs;
}

export function recordGroqFailure(err: unknown, nowMs: number = Date.now()): {
  kind: string;
  opened: boolean;
} {
  const { kind, tripImmediately } = classifyGroqError(err);
  groqBreaker.consecutiveFailures += 1;
  groqBreaker.lastErrorKind = kind;
  if (tripImmediately || groqBreaker.consecutiveFailures >= GROQ_FAILURE_THRESHOLD) {
    groqBreaker.openedAtMs = nowMs;
    return { kind, opened: true };
  }
  return { kind, opened: false };
}

/** Test-only: reset in-memory Groq circuit breaker. */
export function _resetGroqCircuitForTesting(): void {
  groqBreaker.consecutiveFailures = 0;
  groqBreaker.openedAtMs = null;
  groqBreaker.lastErrorKind = null;
  groqBreaker.lastSuccessAtMs = null;
}

export type AIProviderHealth = {
  provider: 'groq' | 'anthropic' | 'gemini' | 'elevenlabs';
  configured: boolean;
  status: 'healthy' | 'degraded' | 'unconfigured';
  circuitState: CircuitState;
  detail?: string;
};

function hasKey(raw: string | undefined): boolean {
  return Boolean(raw?.replace(/[\r\n\0]/g, '').trim());
}

/**
 * Non-secret operational snapshot of all configured AI providers.
 * Safe to expose to admin health/cockpit views.
 */
export function getAIProviderHealth(
  env: Record<string, string | undefined> = process.env,
  nowMs: number = Date.now(),
): AIProviderHealth[] {
  const groqConfigured = hasKey(env.GROQ_API_KEY);
  const groqOpen = isGroqCircuitOpen(nowMs);
  const anthropicConfigured = hasKey(env.ANTHROPIC_API_KEY);
  const geminiConfigured = hasKey(env.GEMINI_API_KEY);
  const elevenConfigured = hasKey(env.ELEVENLABS_API_KEY);

  return [
    {
      provider: 'groq',
      configured: groqConfigured,
      status: !groqConfigured ? 'unconfigured' : groqOpen ? 'degraded' : 'healthy',
      circuitState: groqOpen ? 'open' : 'closed',
      ...(groqOpen && groqBreaker.lastErrorKind
        ? { detail: `Circuit open (${groqBreaker.lastErrorKind})` }
        : {}),
    },
    {
      provider: 'anthropic',
      configured: anthropicConfigured,
      status: anthropicConfigured ? 'healthy' : 'unconfigured',
      circuitState: 'closed',
      ...(anthropicConfigured ? { detail: DEFAULT_ANTHROPIC_MODEL } : {}),
    },
    {
      provider: 'gemini',
      configured: geminiConfigured,
      status: geminiConfigured ? 'healthy' : 'unconfigured',
      circuitState: 'closed',
      ...(geminiConfigured ? { detail: resolveSafeGeminiModel(env.GEMINI_MODEL) } : {}),
    },
    {
      provider: 'elevenlabs',
      configured: elevenConfigured,
      status: elevenConfigured ? 'healthy' : 'unconfigured',
      circuitState: 'closed',
    },
  ];
}
