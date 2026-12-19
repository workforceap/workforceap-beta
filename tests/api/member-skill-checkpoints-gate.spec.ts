import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/server', () => ({
  NextRequest: Request,
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      }),
  },
}));

vi.mock('@/lib/auth/server', () => ({
  getUser: vi.fn(),
}));

vi.mock('@/lib/auth/ensureUser', () => ({
  ensureUserInDb: vi.fn(async () => undefined),
}));

vi.mock('@/lib/events/track', () => ({
  trackEvent: vi.fn(async () => undefined),
}));

vi.mock('@/lib/observability/captureApiError', () => ({
  captureApiError: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: any) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? arg(prisma) : Promise.all(arg);
    }),
    user: { findUnique: vi.fn() },
    courseProgress: { findFirst: vi.fn() },
    courseraCourseProgress: { findFirst: vi.fn() },
  },
}));

import { POST } from '@/app/api/member/skill-checkpoints/route';
import { ALL_CHECKPOINT_PACKS } from '@/lib/content/checkpoints';
import { getUser } from '@/lib/auth/server';
import { prisma } from '@/lib/db/prisma';
import { trackEvent } from '@/lib/events/track';

const USER_ID = '550e8400-e29b-41d4-a716-446655440099';
const pack = ALL_CHECKPOINT_PACKS[0]!;
const course1 = pack.courses[0]!;
const course2 = pack.courses[1]!;
const checkpoint2 = course2.checkpoints[0]!;

function req(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/member/skill-checkpoints', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/member/skill-checkpoints completion gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getUser).mockResolvedValue({ id: USER_ID, email: 'member@example.test' } as any);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      enrolledProgram: pack.programSlug,
      courseEnrollments: [{ programSlug: pack.programSlug, curriculumVersion: 'legacy-v1', isPrimary: true }],
    } as any);
    vi.mocked(prisma.courseProgress.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.courseraCourseProgress.findFirst).mockResolvedValue(null);
  });

  it('rejects caller-supplied courseSlug mismatch so a completed course cannot unlock another course checkpoint', async () => {
    vi.mocked(prisma.courseProgress.findFirst).mockImplementation((async (query: any) => {
      const slugs: string[] = query?.where?.courseSlug?.in ?? [];
      return slugs.includes(course1.courseSlug) ? { id: 'cp-1' } : null;
    }) as any);

    const res = await POST(req({
      checkpointId: checkpoint2.id,
      programSlug: pack.programSlug,
      courseSlug: course1.courseSlug,
      passed: true,
    }) as any);

    expect(res.status).toBe(403);
    expect(prisma.courseProgress.findFirst).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it('rejects when the checkpoint course is not completed', async () => {
    const res = await POST(req({
      checkpointId: checkpoint2.id,
      programSlug: pack.programSlug,
      courseSlug: course2.courseSlug,
      passed: true,
    }) as any);

    expect(res.status).toBe(403);
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it('records the checkpoint when the trusted checkpoint course is completed', async () => {
    vi.mocked(prisma.courseProgress.findFirst).mockResolvedValue({ id: 'cp-2' } as any);

    const res = await POST(req({
      checkpointId: checkpoint2.id,
      programSlug: pack.programSlug,
      courseSlug: course2.courseSlug,
      passed: true,
    }) as any);

    expect(res.status).toBe(200);
    expect(trackEvent).toHaveBeenCalledWith(expect.objectContaining({
      userId: USER_ID,
      eventName: 'skill_checkpoint_completed',
      entityId: checkpoint2.id,
    }));
  });
});
