// @vitest-environment node
/**
 * POST /api/member/skill-checkpoints records a caller-userId event.
 * Unsigned is 401. Invalid JSON / unknown checkpoint is 400 before
 * trackEvent. Body programSlug/courseSlug are currently recorded even
 * when they do not match the catalog checkpoint (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureUserInDb: vi.fn(),
  trackEvent: vi.fn(),
  captureApiError: vi.fn(),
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

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: h.captureApiError,
}));

const { POST } = await import('@/app/api/member/skill-checkpoints/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const CHECKPOINT_ID = 'data-analytics-course-1-cp-1';
const VALID = {
  checkpointId: CHECKPOINT_ID,
  programSlug: 'data-analytics-professional-certificate-google',
  courseSlug: 'data-analytics-course-1',
  passed: true,
};

function postRequest(body?: unknown) {
  return new Request('http://localhost/api/member/skill-checkpoints', {
    method: 'POST',
    ...(body === undefined
      ? {}
      : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
  });
}

describe('POST /api/member/skill-checkpoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.trackEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.ensureUserInDb).not.toHaveBeenCalled();
    expect(h.trackEvent).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid JSON without a write', async () => {
    const res = await POST(postRequest('{') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.trackEvent).not.toHaveBeenCalled();
  });

  it('returns 400 when checkpointId is missing', async () => {
    const res = await POST(postRequest({ programSlug: 'x', courseSlug: 'y', passed: true }) as never);
    expect(res.status).toBe(400);
    expect(h.trackEvent).not.toHaveBeenCalled();
  });

  it('returns 400 when the checkpoint id is unknown', async () => {
    const res = await POST(
      postRequest({
        checkpointId: 'not-a-real-checkpoint',
        programSlug: 'data-analytics-professional-certificate-google',
        courseSlug: 'data-analytics-course-1',
        passed: true,
      }) as never,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Checkpoint not found' });
    expect(h.trackEvent).not.toHaveBeenCalled();
  });

  it('records the caller userId and catalog demonstratedSkill', async () => {
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.ensureUserInDb).toHaveBeenCalledWith({ id: USER_ID, email: 'pat@example.test' });
    expect(h.trackEvent).toHaveBeenCalledWith({
      userId: USER_ID,
      eventName: 'skill_checkpoint_completed',
      entityType: 'skill_checkpoint',
      entityId: CHECKPOINT_ID,
      metadata: {
        programSlug: VALID.programSlug,
        courseSlug: VALID.courseSlug,
        passed: true,
        demonstratedSkill: 'Tell the difference between data types in a spreadsheet',
      },
      sourcePage: '/dashboard/ai-tools/skill-checkpoints',
    });
  });

  it('currently records body programSlug/courseSlug even when they disagree with the catalog (pinned)', async () => {
    const res = await POST(
      postRequest({
        checkpointId: CHECKPOINT_ID,
        programSlug: 'cybersecurity-professional-certificate-google',
        courseSlug: 'some-other-course',
        passed: false,
      }) as never,
    );
    expect(res.status).toBe(200);
    expect(h.trackEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        entityId: CHECKPOINT_ID,
        metadata: expect.objectContaining({
          programSlug: 'cybersecurity-professional-certificate-google',
          courseSlug: 'some-other-course',
          passed: false,
          demonstratedSkill: 'Tell the difference between data types in a spreadsheet',
        }),
      }),
    );
  });

  it('returns 500 Failed to record checkpoint when trackEvent throws', async () => {
    h.trackEvent.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(VALID) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to record checkpoint' });
    expect(h.captureApiError).toHaveBeenCalled();
  });
});
