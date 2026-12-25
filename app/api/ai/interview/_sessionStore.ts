import { Redis } from '@upstash/redis';

export type InterviewSessionRecord = {
  userId: string;
  questions: Array<{ question: string; type: string }>;
  responses: Array<{ question: string; answer: string }>;
  startedAt: string;
  completedAt?: string;
};

export const INTERVIEW_SESSION_TTL_SECONDS = 3_600;
const KEY_PREFIX = 'interview-session:v1:';

const devFallbackStore = new Map<string, { record: InterviewSessionRecord; expiresAtMs: number }>();

type SessionRedis = Pick<Redis, 'get' | 'set' | 'del'>;

let cachedRedis: SessionRedis | null | undefined;

function getRedis(): SessionRedis | null {
  if (cachedRedis !== undefined) return cachedRedis;
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (url && token) {
    cachedRedis = new Redis({ url, token });
    return cachedRedis;
  }
  cachedRedis = null;
  return null;
}

/** Test-only: clear dev fallback and inject/reset Redis client. */
export function _setInterviewSessionRedisForTesting(redis: SessionRedis | null | undefined): void {
  cachedRedis = redis;
  devFallbackStore.clear();
}

function keyFor(sessionId: string): string {
  return `${KEY_PREFIX}${sessionId}`;
}

export async function getInterviewSession(sessionId: string): Promise<InterviewSessionRecord | null> {
  const redis = getRedis();
  if (redis) {
    const raw = await redis.get<unknown>(keyFor(sessionId));
    if (!raw) return null;
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as InterviewSessionRecord;
      } catch {
        return null;
      }
    }
    return raw as InterviewSessionRecord;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Interview session store requires Upstash Redis in production');
  }
  const entry = devFallbackStore.get(sessionId);
  if (!entry) return null;
  if (Date.now() > entry.expiresAtMs) {
    devFallbackStore.delete(sessionId);
    return null;
  }
  return entry.record;
}

export async function saveInterviewSession(
  sessionId: string,
  record: InterviewSessionRecord,
): Promise<void> {
  const redis = getRedis();
  if (redis) {
    await redis.set(keyFor(sessionId), JSON.stringify(record), {
      ex: INTERVIEW_SESSION_TTL_SECONDS,
    });
    return;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Interview session store requires Upstash Redis in production');
  }
  devFallbackStore.set(sessionId, {
    record,
    expiresAtMs: Date.now() + INTERVIEW_SESSION_TTL_SECONDS * 1_000,
  });
}

export async function deleteInterviewSession(sessionId: string): Promise<void> {
  const redis = getRedis();
  if (redis) {
    await redis.del(keyFor(sessionId));
    return;
  }
  devFallbackStore.delete(sessionId);
}
