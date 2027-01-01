// @vitest-environment node
/**
 * POST /api/member/skill-checkpoints leftover writes. Unsigned is 401
 * before parse. Invalid JSON is 400 without a lookup. Missing
 * checkpointId currently "Required" (pinned). The caller id is the event
 * owner. Progress-backed CourseProgress currently uses NULLS LAST on
 * lastActivityAt (pinned). Throw currently 500
 * `{ error: 'Failed to record checkpoint' }` without echoing upstream
 * text. Unknown checkpoint ids 400. Completion mismatch stays in
 * member-skill-checkpoints-gate.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  ensureUserInDb: vi.fn(),
  trackEvent: vi.fn(),
  findUnique: vi.fn(),
  courseProgressFindFirst: vi.fn(),
  courseraFindFirst: vi.fn(),
  courseraFindMany: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/ensureUser', () => ({ ensureUserInDb: h.ensureUserInDb }));
vi.mock('@/lib/events/track', () => ({ trackEvent: h.trackEvent }));
vi.mock('@/lib/observability/captureApiError', () => ({ captureApiError: vi.fn() }));
vi.mock('@/lib/coursera/learnerProgress', () => ({
  fetchLearnerProgressFromB4B: vi.fn(async () => new Map()),
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function'
        ? (arg as (tx: unknown) => unknown)(prisma)
        : Promise.all(arg as unknown[]);
    }),
    user: { findUnique: h.findUnique },
    courseProgress: { findFirst: h.courseProgressFindFirst },
    courseraCourseProgress: { findFirst: h.courseraFindFirst, findMany: h.courseraFindMany },
  },
}));

const { POST } = await import('@/app/api/member/skill-checkpoints/route');
const { ALL_CHECKPOINT_PACKS } = await import('@/lib/content/checkpoints');
const { PROGRESS_BACKED_COURSE_PROGRESS_QUERY, PROGRESS_BACKED_COURSERA_PROGRESS_QUERY } =
  await import('@/lib/member/currentOrganizationEnrollments');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const pack = ALL_CHECKPOINT_PACKS[0]!;
const course = pack.courses[0]!;
const checkpoint = course.checkpoints[0]!;

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/member/skill-checkpoints', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
  );
}

const validBody = {
  checkpointId: checkpoint.id,
  programSlug: pack.programSlug,
  courseSlug: course.courseSlug,
  passed: true,
};

describe('POST /api/member/skill-checkpoints leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.ensureUserInDb.mockResolvedValue(undefined);
    h.trackEvent.mockResolvedValue(undefined);
    h.findUnique.mockResolvedValue({
      organizationId: 'org-a',
      enrolledProgram: pack.programSlug,
      courseEnrollments: [
        {
          organizationId: 'org-a',
          programSlug: pack.programSlug,
          curriculumVersion: 'legacy-v1',
          isPrimary: true,
        },
      ],
      courseProgress: [],
      courseraCourseProgress: [],
    });
    h.courseProgressFindFirst.mockResolvedValue({ id: 'cp-1' });
    h.courseraFindFirst.mockResolvedValue(null);
    h.courseraFindMany.mockResolvedValue([]);
  });

  it('returns 401 before parse when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post(validBody);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.trackEvent).not.toHaveBeenCalled();
  });

  it('returns 400 without a lookup when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.trackEvent).not.toHaveBeenCalled();
  });

  it('returns 400 when the checkpoint id is unknown', async () => {
    const res = await post({
      checkpointId: 'not-a-real-checkpoint',
      programSlug: pack.programSlug,
      courseSlug: course.courseSlug,
      passed: true,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Checkpoint not found' });
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.trackEvent).not.toHaveBeenCalled();
  });

  it('currently returns "Required" for a missing checkpointId', async () => {
    const res = await post({
      programSlug: pack.programSlug,
      courseSlug: course.courseSlug,
      passed: true,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Required' });
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('loads progress-backed rows with null activity last and records for the caller', async () => {
    const res = await post(validBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: expect.objectContaining({
        courseProgress: PROGRESS_BACKED_COURSE_PROGRESS_QUERY,
        courseraCourseProgress: PROGRESS_BACKED_COURSERA_PROGRESS_QUERY,
      }),
    });
    expect(h.trackEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        eventName: 'skill_checkpoint_completed',
        entityId: checkpoint.id,
        metadata: expect.objectContaining({
          demonstratedSkill: checkpoint.demonstratedSkill,
        }),
      }),
    );
  });

  it('returns 500 without upstream text when the write throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.trackEvent.mockRejectedValue(new Error('db.internal:5432'));
    const res = await post(validBody);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Failed to record checkpoint' });
    expect(text).not.toContain('db.internal');
    spy.mockRestore();
  });
});
