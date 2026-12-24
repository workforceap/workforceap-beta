// @vitest-environment node
/**
 * POST /api/member/resume/plain-text leftover writes. Unsigned is 401 before
 * the save limiter. 429 currently fires before parse (pinned). Invalid JSON
 * is 400 without a write. Short text currently uses RESUME_TEXT_SAVE_ERROR
 * (pinned). The caller id is the save owner. Throw currently 500
 * `{ error: 'Failed to save resume text' }` without echoing upstream text.
 * Revision CAS stays in resume-builder.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  checkResumeDraftSaveRateLimit: vi.fn(),
  findUnique: vi.fn(),
  saveEnhancedResumeText: vi.fn(),
  isResumeProfileConflict: vi.fn(),
  completeCareerOsResumeActions: vi.fn(),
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

vi.mock('@/lib/rate-limit', () => ({
  checkResumeDraftSaveRateLimit: h.checkResumeDraftSaveRateLimit,
}));

vi.mock('@/lib/resume/resumeProfileStorage', () => ({
  saveEnhancedResumeText: h.saveEnhancedResumeText,
  isResumeProfileConflict: h.isResumeProfileConflict,
}));

vi.mock('@/lib/workflows/completeCareerOsActions', () => ({
  completeCareerOsResumeActions: h.completeCareerOsResumeActions,
}));

vi.mock('@/lib/audit', () => ({ auditLog: h.auditLog }));
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: h.logAuditEvent }));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function'
        ? (arg as (tx: unknown) => unknown)(prisma)
        : Promise.all(arg as unknown[]);
    }),
    profile: { findUnique: h.findUnique },
  },
}));

const { POST } = await import('@/app/api/member/resume/plain-text/route');
const { RESUME_TEXT_SAVE_ERROR } = await import('@/lib/resume/extractionQuality');
const { getResumeProfileRevision } = await import('@/lib/resume/resumeProfileRevision');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const ORIGINAL = `${USER_ID}/resume-original-a.pdf`;
const ENHANCED = `${USER_ID}/resume-enhanced-a.txt`;
const DRAFT = 'Software engineer with experience building and testing applications.';

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/member/resume/plain-text', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }) as never,
  );
}

describe('POST /api/member/resume/plain-text leftover writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.checkResumeDraftSaveRateLimit.mockResolvedValue({ success: true });
    h.findUnique.mockResolvedValue({
      resumeOriginalPath: ORIGINAL,
      resumeEnhancedPath: ENHANCED,
    });
    h.saveEnhancedResumeText.mockResolvedValue(`${USER_ID}/resume-enhanced-b.txt`);
    h.isResumeProfileConflict.mockReturnValue(false);
    h.completeCareerOsResumeActions.mockResolvedValue({ completedCount: 0, actionIds: [] });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before the save limiter when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await post({
      plainText: DRAFT,
      resumeRevision: getResumeProfileRevision(ORIGINAL, ENHANCED),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.checkResumeDraftSaveRateLimit).not.toHaveBeenCalled();
    expect(h.saveEnhancedResumeText).not.toHaveBeenCalled();
  });

  it('currently rate-limits before parse', async () => {
    h.checkResumeDraftSaveRateLimit.mockResolvedValue({ success: false });
    const res = await post('not-json');
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: 'Resume save limit reached. Wait a moment, then save again.',
    });
    expect(h.checkResumeDraftSaveRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('returns 400 without a write when the body is invalid JSON', async () => {
    const res = await post('not-json');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid JSON' });
    expect(h.saveEnhancedResumeText).not.toHaveBeenCalled();
  });

  it('currently refuses short text with RESUME_TEXT_SAVE_ERROR', async () => {
    const res = await post({
      plainText: 'too short',
      resumeRevision: getResumeProfileRevision(ORIGINAL, ENHANCED),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: RESUME_TEXT_SAVE_ERROR });
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.saveEnhancedResumeText).not.toHaveBeenCalled();
  });

  it('saves for the caller against the captured profile pointers', async () => {
    const revision = getResumeProfileRevision(ORIGINAL, ENHANCED);
    const res = await post({ plainText: DRAFT, resumeRevision: revision });
    expect(res.status).toBe(200);
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      select: { resumeOriginalPath: true, resumeEnhancedPath: true },
    });
    expect(h.saveEnhancedResumeText).toHaveBeenCalledWith(
      USER_ID,
      DRAFT,
      { resumeOriginalPath: ORIGINAL, resumeEnhancedPath: ENHANCED },
    );
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: USER_ID,
        action: 'member.resume.savePlainText',
        targetType: 'Resume',
        targetId: USER_ID,
      }),
    );
  });

  it('returns 500 without upstream text when save throws', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.saveEnhancedResumeText.mockRejectedValue(new Error('storage.internal:443'));
    const res = await post({
      plainText: DRAFT,
      resumeRevision: getResumeProfileRevision(ORIGINAL, ENHANCED),
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'Failed to save resume text' });
    expect(text).not.toContain('storage.internal');
    spy.mockRestore();
  });
});
