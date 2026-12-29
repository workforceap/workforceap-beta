// @vitest-environment node
/**
 * POST /api/admin/jobs/[id]/suggest-matches emails student name/program
 * PII to the job's employer. Unsigned is 401 before org. Non-admin is 403
 * before org. Race claiming stays in admin-suggest-matches-route.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isAdmin: vi.fn(),
  getActorOrganizationId: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  queryRaw: vi.fn(),
  updateMany: vi.fn(),
  sendEmail: vi.fn(),
  diagnostic: vi.fn(),
  testRecipient: vi.fn(),
  dryRun: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: () => {},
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

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    job: { findUnique: h.findUnique, update: h.update },
    aIJobMatch: { updateMany: h.updateMany },
    $queryRaw: h.queryRaw,
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  return { prisma };
});

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: async (_orgId: string, fn: (db: { job: { findUnique: typeof h.findUnique; update: typeof h.update } }) => unknown) =>
    fn({ job: { findUnique: h.findUnique, update: h.update } }),
}));

vi.mock('@/lib/email', () => ({ sendMatchActionEmail: h.sendEmail }));
vi.mock('@/lib/diagnostics', () => ({ recordWorkflowDiagnostic: h.diagnostic }));
vi.mock('@/lib/admin/matchSuggestionsConfig', () => ({
  getMatchSuggestionsTestRecipient: h.testRecipient,
  isMatchSuggestionsDryRun: h.dryRun,
}));
vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: vi.fn(async () => undefined),
}));

const { POST } = await import('@/app/api/admin/jobs/[id]/suggest-matches/route');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';
const JOB_ID = '550e8400-e29b-41d4-a716-446655440003';
const FOREIGN_ID = '550e8400-e29b-41d4-a716-4466554400b0';

function jobRow(overrides: Record<string, unknown> = {}) {
  return {
    id: JOB_ID,
    title: 'Help Desk Analyst',
    status: 'live',
    employer: { contactEmail: 'hiring@example.test', companyName: 'Acme' },
    aiMatches: [
      {
        id: 'match-1',
        jobId: JOB_ID,
        studentId: 'student-1',
        matchScore: 92,
        student: { id: 'student-1', fullName: 'Jane Candidate', enrolledProgram: 'IT Support' },
      },
    ],
    ...overrides,
  };
}

function post(id = JOB_ID) {
  return POST(
    new Request(`http://localhost/api/admin/jobs/${id}/suggest-matches`, { method: 'POST' }) as never,
    { params: Promise.resolve({ id }) },
  );
}

describe('POST /api/admin/jobs/[id]/suggest-matches leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: ADMIN_ID });
    h.isAdmin.mockResolvedValue(true);
    h.getActorOrganizationId.mockResolvedValue(ORG_ID);
    h.findUnique.mockResolvedValue(jobRow());
    h.update.mockResolvedValue({});
    h.queryRaw.mockResolvedValue([{ id: 'match-1' }]);
    h.updateMany.mockResolvedValue({ count: 1 });
    h.sendEmail.mockResolvedValue({ ok: true });
    h.diagnostic.mockResolvedValue(undefined);
    h.testRecipient.mockReturnValue(undefined);
    h.dryRun.mockReturnValue(false);
    h.auditLog.mockResolvedValue(undefined);
  });

  it('returns 401 before org resolution when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.isAdmin).not.toHaveBeenCalled();
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('returns 403 before org resolution when the caller is not an admin', async () => {
    h.isAdmin.mockResolvedValue(false);
    const res = await post();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.getActorOrganizationId).not.toHaveBeenCalled();
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('returns 404 without an email for a foreign job', async () => {
    h.findUnique.mockResolvedValue(null);
    const res = await post(FOREIGN_ID);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Job not found' });
    expect(h.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: FOREIGN_ID },
        include: expect.objectContaining({
          aiMatches: expect.objectContaining({ take: 5, where: { status: 'suggested' } }),
        }),
      }),
    );
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('returns 400 without an email when the job is not live', async () => {
    h.findUnique.mockResolvedValue(jobRow({ status: 'pending' }));
    const res = await post();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Match suggestions can only be sent for live jobs' });
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('returns 400 without an email when there are no suggested matches', async () => {
    h.findUnique.mockResolvedValue(jobRow({ aiMatches: [] }));
    const res = await post();
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'No matches to suggest. Run AI matching first.' });
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('emails student name and program PII to the stored employer address', async () => {
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      count: 1,
      testMode: false,
      employerNotifiedUpdate: 'ok',
    });
    expect(h.sendEmail).toHaveBeenCalledWith({
      to: 'hiring@example.test',
      jobTitle: 'Help Desk Analyst',
      companyName: 'Acme',
      matches: [{ name: 'Jane Candidate', program: 'IT Support', score: 92 }],
    });
  });

  it('reverts claimed rows and currently echoes the provider error as 502', async () => {
    h.sendEmail.mockResolvedValue({ ok: false, error: 'bounce' });
    const res = await post();
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'bounce' });
    expect(h.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['match-1'] }, status: 'employer_notified' },
      data: expect.objectContaining({ status: 'suggested' }),
    });
  });

  it('returns 500 when the job lookup throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.findUnique.mockRejectedValue(new Error('db down'));
    const res = await post();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });
});
