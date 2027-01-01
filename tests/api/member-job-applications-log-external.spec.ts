// @vitest-environment node
/**
 * POST /api/member/job-applications/log-external writes an APPLIED tracker
 * row for the caller. Unsigned is 401 before provision. The route currently
 * provisions before parse (pinned). Missing company currently says
 * "Required" (pinned). Dangerous URL checks live in sec-pack-2b-url-ssrf.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureUserInDb: vi.fn(),
  create: vi.fn(),
  messageCreate: vi.fn(),
  awardPoints: vi.fn(),
  trackEvent: vi.fn(),
  getThread: vi.fn(),
  recentTools: vi.fn(),
  captureApiError: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/ensureUser', () => ({
  ensureUserInDb: h.ensureUserInDb,
}));

vi.mock('@/lib/events/track', () => ({
  trackEvent: h.trackEvent,
}));

vi.mock('@/lib/member/points', () => ({
  awardPoints: h.awardPoints,
}));

vi.mock('@/lib/messages/counselorThread', () => ({
  getOrCreateMemberCounselorThread: h.getThread,
}));

vi.mock('@/lib/member/applicationAiFeedback', () => ({
  findRecentAiToolsForApplicationFeedback: h.recentTools,
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    jobApplication: { create: h.create },
    message: { create: h.messageCreate },
  },
}));

const { POST } = await import('@/app/api/member/job-applications/log-external/route');
const { prisma } = await import('@/lib/db/prisma');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const APP_ID = '550e8400-e29b-41d4-a716-446655440099';
const APPLIED_AT = new Date('2026-12-13T10:00:00.000Z');
const VALID = {
  company: 'Acme',
  role: 'Help desk',
  source: 'INDEED',
  url: 'https://indeed.com/job/1',
  notes: 'Logged after applying on Indeed.',
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/member/job-applications/log-external', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

describe('POST /api/member/job-applications/log-external leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.create.mockResolvedValue({ id: APP_ID, appliedAt: APPLIED_AT });
    h.messageCreate.mockResolvedValue({ id: 'msg-1' });
    h.awardPoints.mockResolvedValue(undefined);
    h.trackEvent.mockResolvedValue(undefined);
    h.getThread.mockResolvedValue({ id: 'thread-1' });
    h.recentTools.mockResolvedValue([]);
  });

  it('returns 401 before provision when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('currently provisions before parse', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(h.ensureUserInDb).toHaveBeenCalledWith({ id: USER_ID });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('currently says Required when company is missing after provision', async () => {
    const res = await POST(postRequest({ role: 'Help desk' }) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Required' });
    expect(h.ensureUserInDb).toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it('creates APPLIED for the caller, awards points, and notifies the counselor thread', async () => {
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      applicationId: APP_ID,
      appliedAt: APPLIED_AT.toISOString(),
      promptAiFeedback: false,
      recentTools: [],
    });
    expect(h.create).toHaveBeenCalledWith({
      data: {
        userId: USER_ID,
        company: 'Acme',
        role: 'Help desk',
        status: 'APPLIED',
        appliedAt: expect.any(Date),
        source: 'INDEED',
        url: 'https://indeed.com/job/1',
        notes: 'Logged after applying on Indeed.',
      },
    });
    expect(h.awardPoints).toHaveBeenCalledWith(USER_ID, 'job_application', APP_ID);
    expect(h.getThread).toHaveBeenCalledWith(USER_ID);
    expect(h.messageCreate).toHaveBeenCalledWith({
      data: {
        threadId: 'thread-1',
        authorId: USER_ID,
        body: 'Applied to Help desk at Acme via Indeed (https://indeed.com/job/1). Logged from the Job Board.',
      },
    });
    expect(h.recentTools).toHaveBeenCalledWith(prisma, USER_ID);
  });

  it('maps a non-canonical source onto OTHER and prefixes the board label', async () => {
    const res = await POST(postRequest({
      company: 'Acme',
      role: 'Help desk',
      source: 'GLASSDOOR',
    }) as never);
    expect(res.status).toBe(200);
    expect(h.create.mock.calls[0][0].data.source).toBe('OTHER');
    expect(h.create.mock.calls[0][0].data.notes).toBe('Source board: Glassdoor');
  });

  it('still returns 200 when counselor notify throws', async () => {
    h.getThread.mockRejectedValue(new Error('thread down'));
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(200);
    expect(h.create).toHaveBeenCalled();
    expect(h.messageCreate).not.toHaveBeenCalled();
  });

  it('returns Failed to log application when create throws', async () => {
    h.create.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to log application' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});
