// @vitest-environment node
/**
 * POST /api/admin/members/[id]/skill-checkpoints records an admin
 * mission override for a tenant member. Unsigned is 401 before SQL.
 * Non-admin is 403 before org. Parse happens before the member lookup.
 * 401/403/404 stays in staff-mutation-authz-matrix.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  recordMissionResult: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  isAdmin: h.isAdmin,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getActorOrganizationId: h.getActorOrganizationId,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({ user: { findFirst: h.findFirst } }),
    ),
  },
}));

vi.mock('@/lib/member/skillMissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/member/skillMissions')>()),
  recordMissionResult: h.recordMissionResult,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: h.logAuditEvent }));

const { POST } = await import('@/app/api/admin/members/[id]/skill-checkpoints/route');
const { resolveSkillMissionsForCurriculum, buildSkillMissionEventKey } = await import(
  '@/lib/member/skillMissionCurriculum'
);
const { LEGACY_CURRICULUM_VERSION } = await import('@/lib/content/programCurriculumManifest');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

const programSlug = 'digital-literacy-empowerment-class';
const [mission] = resolveSkillMissionsForCurriculum({
  programSlug,
  curriculumVersion: LEGACY_CURRICULUM_VERSION,
});
const checkpointKey = buildSkillMissionEventKey({
  programSlug,
  curriculumVersion: LEGACY_CURRICULUM_VERSION,
  missionCourseSlug: mission!.definition.courseSlug,
});

function post(body: unknown, id = MEMBER_ID) {
  return POST(
    new Request(`http://localhost/api/admin/members/${id}/skill-checkpoints`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ id }) },
  );
}

const validBody = {
  checkpointKey,
  decision: 'passed' as const,
  programSlug,
  notes: '  Staff override  ',
};

describe('POST /api/admin/members/[id]/skill-checkpoints leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({
      id: MEMBER_ID,
      enrolledProgram: programSlug,
      courseEnrollments: [],
    });
    h.recordMissionResult.mockResolvedValue({ kind: 'recorded' });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post(validBody);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.recordMissionResult).not.toHaveBeenCalled();
  });

  it('returns 403 before org resolution when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await post(validBody);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.recordMissionResult).not.toHaveBeenCalled();
  });

  it('parses before the member lookup when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.recordMissionResult).not.toHaveBeenCalled();
  });

  it('returns 400 without a write when checkpointKey is missing', async () => {
    const res = await post({ decision: 'passed', programSlug });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Required' });
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.recordMissionResult).not.toHaveBeenCalled();
  });

  it('returns 404 without a write for a foreign member', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await post(validBody, FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.findFirst).toHaveBeenCalledWith({
      where: { id: FOREIGN_ID, deletedAt: null, organizationId: ORG_ID },
      select: {
        id: true,
        organizationId: true,
        enrolledProgram: true,
        courseEnrollments: {
          select: { organizationId: true, programSlug: true, curriculumVersion: true, isPrimary: true },
          orderBy: [{ isPrimary: 'desc' }, { enrolledAt: 'desc' }],
        },
      },
    });
    expect(h.recordMissionResult).not.toHaveBeenCalled();
  });

  it('returns 400 without a write when the checkpoint program does not match', async () => {
    h.findFirst.mockResolvedValue({
      id: MEMBER_ID,
      enrolledProgram: 'it-support-professional-certificate-ibm',
      courseEnrollments: [],
    });
    const res = await post(validBody);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Checkpoint program does not match the member's active program.",
    });
    expect(h.recordMissionResult).not.toHaveBeenCalled();
  });

  it('returns 400 without a write for an unknown mission key', async () => {
    const res = await post({
      ...validBody,
      checkpointKey: `${programSlug}:mission:not-a-real-course`,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Unknown mission for this program.' });
    expect(h.recordMissionResult).not.toHaveBeenCalled();
  });

  it('records the mission for the path memberId with trimmed notes', async () => {
    const res = await post(validBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.recordMissionResult).toHaveBeenCalledWith({
      userId: MEMBER_ID,
      programSlug,
      curriculumVersion: LEGACY_CURRICULUM_VERSION,
      courseSlug: mission!.definition.courseSlug,
      assignedCourseSlug: mission!.assignedCourseSlug,
      result: {
        verdict: 'passed',
        coachingNote: 'Staff override',
        starStory: '',
        resumeBullet: '',
        skillsUnlocked: [],
      },
      aiToolResultId: null,
    });
  });

  it('defaults blank notes to Admin override and records needs_retry', async () => {
    const res = await post({
      checkpointKey,
      decision: 'needs_retry',
      programSlug,
      notes: '   ',
    });
    expect(res.status).toBe(200);
    expect(h.recordMissionResult).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: MEMBER_ID,
        result: expect.objectContaining({
          verdict: 'needs_retry',
          coachingNote: 'Admin override.',
        }),
      }),
    );
  });

  it('returns 500 when recording the mission throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.recordMissionResult.mockRejectedValue(new Error('db down'));
    const res = await post(validBody);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
