// @vitest-environment node
/**
 * POST /api/counselor/sessions/upload-resume writes a resume blob for a
 * member the counselor is authorized to act on. Unsigned is 401. A
 * non-staff caller is 403 before form parse. Act-on-behalf refusal and a
 * tenant miss 404/403 before storage is constructed. Uploads use the
 * authorized subject id, not a raw form UUID.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  isCounselor: vi.fn(),
  isAdmin: vi.fn(),
  isSuperAdmin: vi.fn(),
  resolveActOnBehalf: vi.fn(),
  getSubjectOrganizationId: vi.fn(),
  findFirst: vi.fn(),
  getSupabaseAdmin: vi.fn(),
  prepareResumeUpload: vi.fn(),
  replaceResumeObjectsAtomically: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) =>
      new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      }),
  },
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/auth/roles', () => ({
  isCounselor: h.isCounselor,
  isAdmin: h.isAdmin,
  isSuperAdmin: h.isSuperAdmin,
}));

vi.mock('@/lib/auth/actAsSubject', () => ({
  resolveActOnBehalf: h.resolveActOnBehalf,
}));

vi.mock('@/lib/tenant/organization', () => ({
  getSubjectOrganizationId: h.getSubjectOrganizationId,
}));

vi.mock('@/lib/tenant/withTenantScope', () => ({
  withTenantScope: vi.fn(async (_orgId: string, fn: (db: { user: { findFirst: typeof h.findFirst } }) => unknown) =>
    fn({ user: { findFirst: h.findFirst } }),
  ),
}));

vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: h.getSupabaseAdmin,
}));

vi.mock('@/lib/resume/prepareResumeUpload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/resume/prepareResumeUpload')>();
  return { ...actual, prepareResumeUpload: h.prepareResumeUpload };
});

vi.mock('@/lib/resume/atomicResumeObjectSwap', () => {
  class AtomicResumeObjectSwapError extends Error {
    phase: 'upload' | 'persist';
    field: string | null;
    causeValue: unknown;
    constructor(phase: 'upload' | 'persist', causeValue: unknown, field: string | null = null) {
      super(`Resume ${phase} failed`);
      this.name = 'AtomicResumeObjectSwapError';
      this.phase = phase;
      this.field = field;
      this.causeValue = causeValue;
    }
  }
  return {
    AtomicResumeObjectSwapError,
    replaceResumeObjectsAtomically: h.replaceResumeObjectsAtomically,
  };
});

vi.mock('@/lib/resume/resumeProfileStorage', () => ({
  isResumeProfileConflict: (error: unknown) =>
    Boolean(error && typeof error === 'object' && (error as { code?: string }).code === 'P2034'),
  swapResumeProfilePathsWithCas: vi.fn(),
}));

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
}));

const { POST } = await import('@/app/api/counselor/sessions/upload-resume/route');
const { AtomicResumeObjectSwapError } = await import('@/lib/resume/atomicResumeObjectSwap');

const COUNSELOR_ID = '550e8400-e29b-41d4-a716-446655440001';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440003';
const ORG_ID = '550e8400-e29b-41d4-a716-446655440002';

function formWith(memberId?: string, file?: File) {
  const form = new FormData();
  if (memberId !== undefined) form.set('memberId', memberId);
  if (file) form.set('file', file);
  return new Request('http://localhost/api/counselor/sessions/upload-resume', {
    method: 'POST',
    body: form,
  });
}

const pdfFile = () => new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'resume.pdf', { type: 'application/pdf' });

describe('POST /api/counselor/sessions/upload-resume', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: COUNSELOR_ID });
    h.isCounselor.mockResolvedValue(true);
    h.isAdmin.mockResolvedValue(false);
    h.isSuperAdmin.mockResolvedValue(false);
    h.resolveActOnBehalf.mockResolvedValue({
      ok: true,
      subjectUserId: MEMBER_ID,
      isOnBehalf: true,
      actorUserId: COUNSELOR_ID,
      actorName: 'Casey Counselor',
    });
    h.getSubjectOrganizationId.mockResolvedValue(ORG_ID);
    h.findFirst.mockResolvedValue({ id: MEMBER_ID });
    h.prepareResumeUpload.mockResolvedValue({
      extension: 'pdf',
      contentType: 'application/pdf',
      bytes: new Uint8Array([1, 2, 3]),
      text: 'Pat Rivera\nHelp desk specialist',
      extractionWarning: null,
    });
    h.replaceResumeObjectsAtomically.mockResolvedValue({
      paths: { resumeOriginalPath: `${MEMBER_ID}/resume-original.pdf` },
      previousPaths: { resumeEnhancedPath: null },
    });
    const upload = vi.fn();
    const remove = vi.fn();
    h.getSupabaseAdmin.mockReturnValue({
      storage: { from: () => ({ upload, remove }) },
    });
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before role checks when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(formWith(MEMBER_ID, pdfFile()) as never);
    expect(res.status).toBe(401);
    expect(h.isCounselor).not.toHaveBeenCalled();
    expect(h.resolveActOnBehalf).not.toHaveBeenCalled();
    expect(h.getSupabaseAdmin).not.toHaveBeenCalled();
  });

  it('returns 403 before form parse when the caller is not staff', async () => {
    h.isCounselor.mockResolvedValue(false);
    const res = await POST(formWith(MEMBER_ID, pdfFile()) as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.resolveActOnBehalf).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.getSupabaseAdmin).not.toHaveBeenCalled();
  });

  it('returns 400 when memberId is missing without looking the member up', async () => {
    const res = await POST(formWith(undefined, pdfFile()) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'memberId is required' });
    expect(h.resolveActOnBehalf).not.toHaveBeenCalled();
    expect(h.getSupabaseAdmin).not.toHaveBeenCalled();
  });

  it('returns act-on-behalf status before tenant lookup when the counselor cannot act for that member', async () => {
    h.resolveActOnBehalf.mockResolvedValue({ ok: false, status: 403, error: 'Forbidden' });
    const res = await POST(formWith(MEMBER_ID, pdfFile()) as never);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.resolveActOnBehalf).toHaveBeenCalledWith(COUNSELOR_ID, MEMBER_ID);
    expect(h.getSubjectOrganizationId).not.toHaveBeenCalled();
    expect(h.findFirst).not.toHaveBeenCalled();
    expect(h.getSupabaseAdmin).not.toHaveBeenCalled();
  });

  it('returns 404 without constructing storage when the tenant-scoped member is missing', async () => {
    h.findFirst.mockResolvedValue(null);
    const res = await POST(formWith(MEMBER_ID, pdfFile()) as never);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Member not found' });
    expect(h.getSubjectOrganizationId).toHaveBeenCalledWith(MEMBER_ID);
    expect(h.getSupabaseAdmin).not.toHaveBeenCalled();
  });

  it('returns 400 after the member gate when the file is missing', async () => {
    const res = await POST(formWith(MEMBER_ID) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Provide a file' });
    expect(h.findFirst).toHaveBeenCalled();
    expect(h.prepareResumeUpload).not.toHaveBeenCalled();
    expect(h.getSupabaseAdmin).not.toHaveBeenCalled();
  });

  it('returns 400 with the validation code when prepareResumeUpload rejects the file', async () => {
    const { ResumeUploadValidationError } = await import('@/lib/resume/prepareResumeUpload');
    h.prepareResumeUpload.mockRejectedValue(
      new ResumeUploadValidationError('file_too_large', 'File too large (max 5MB). Your previous resume was kept.'),
    );
    const res = await POST(formWith(MEMBER_ID, pdfFile()) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'File too large (max 5MB). Your previous resume was kept.',
      code: 'file_too_large',
    });
    expect(h.getSupabaseAdmin).not.toHaveBeenCalled();
    expect(h.replaceResumeObjectsAtomically).not.toHaveBeenCalled();
  });

  it('uploads under the authorized subject id and returns sliced extracted text', async () => {
    const res = await POST(formWith(MEMBER_ID, pdfFile()) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      text: 'Pat Rivera\nHelp desk specialist',
      extractionWarning: null,
      enhancedInvalidated: false,
    });
    expect(h.replaceResumeObjectsAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: MEMBER_ID,
        uploads: [
          expect.objectContaining({
            field: 'resumeOriginalPath',
            extension: 'pdf',
            contentType: 'application/pdf',
          }),
        ],
        clearFields: ['resumeEnhancedPath'],
      }),
    );
    expect(h.auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: COUNSELOR_ID,
        action: 'counselor_upload_resume',
        targetId: MEMBER_ID,
      }),
    );
  });

  it('returns 500 when the storage upload phase fails', async () => {
    h.replaceResumeObjectsAtomically.mockRejectedValue(
      new AtomicResumeObjectSwapError('upload', new Error('storage down'), 'resumeOriginalPath'),
    );
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await POST(formWith(MEMBER_ID, pdfFile()) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to upload resume' });
    spy.mockRestore();
  });

  it('returns 500 when getSubjectOrganizationId throws', async () => {
    h.getSubjectOrganizationId.mockRejectedValue(new Error('getSubjectOrganizationId: no user row'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await POST(formWith(MEMBER_ID, pdfFile()) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.getSupabaseAdmin).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
