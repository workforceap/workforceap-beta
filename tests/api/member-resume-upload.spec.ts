// @vitest-environment node
/**
 * POST /api/member/resume/upload stores a resume blob for the caller.
 * Unsigned is 401. Over-quota is 429 before form parse. Uploads use the
 * caller userId, not a body field.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  checkResumeUploadRateLimit: vi.fn(),
  prepareResumeUpload: vi.fn(),
  replaceResumeObjectsAtomically: vi.fn(),
  getSupabaseAdmin: vi.fn(),
  awardPoints: vi.fn(),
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

vi.mock('@/lib/rate-limit', () => ({
  checkResumeUploadRateLimit: h.checkResumeUploadRateLimit,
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
      super(typeof causeValue === 'string' ? causeValue : `Resume ${phase} failed`);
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

vi.mock('@/lib/member/points', () => ({
  awardPoints: h.awardPoints,
}));

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
}));

const { POST } = await import('@/app/api/member/resume/upload/route');
const { AtomicResumeObjectSwapError } = await import('@/lib/resume/atomicResumeObjectSwap');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';

function formWith(file?: File) {
  const form = new FormData();
  if (file) form.set('file', file);
  return new Request('http://localhost/api/member/resume/upload', {
    method: 'POST',
    body: form,
  });
}

const pdfFile = () =>
  new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'resume.pdf', { type: 'application/pdf' });

describe('POST /api/member/resume/upload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.checkResumeUploadRateLimit.mockResolvedValue({ success: true });
    h.prepareResumeUpload.mockResolvedValue({
      extension: 'pdf',
      contentType: 'application/pdf',
      bytes: new Uint8Array([1, 2, 3]),
      text: 'Pat Rivera\nHelp desk specialist',
      extractionWarning: null,
    });
    h.replaceResumeObjectsAtomically.mockResolvedValue({
      paths: { resumeOriginalPath: `${USER_ID}/resume-original.pdf` },
      previousPaths: { resumeEnhancedPath: `${USER_ID}/resume-enhanced.pdf` },
    });
    const upload = vi.fn();
    const remove = vi.fn();
    h.getSupabaseAdmin.mockReturnValue({
      storage: { from: () => ({ upload, remove }) },
    });
    h.awardPoints.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(formWith(pdfFile()) as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.checkResumeUploadRateLimit).not.toHaveBeenCalled();
    expect(h.prepareResumeUpload).not.toHaveBeenCalled();
  });

  it('returns 429 before form parse when over quota', async () => {
    h.checkResumeUploadRateLimit.mockResolvedValue({ success: false });
    const res = await POST(formWith(pdfFile()) as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: 'Too many resume uploads. Please try again later.',
    });
    expect(h.checkResumeUploadRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.prepareResumeUpload).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid form data without preparing a file', async () => {
    const res = await POST(
      new Request('http://localhost/api/member/resume/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      }) as never,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid form data' });
    expect(h.prepareResumeUpload).not.toHaveBeenCalled();
  });

  it('returns 400 when the file field is missing', async () => {
    const res = await POST(formWith() as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Provide a file' });
    expect(h.prepareResumeUpload).not.toHaveBeenCalled();
  });

  it('returns 400 with the validation code when prepareResumeUpload rejects the file', async () => {
    const { ResumeUploadValidationError } = await import('@/lib/resume/prepareResumeUpload');
    h.prepareResumeUpload.mockRejectedValue(
      new ResumeUploadValidationError('invalid_file_type', 'Invalid file type'),
    );
    const res = await POST(formWith(pdfFile()) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid file type', code: 'invalid_file_type' });
    expect(h.replaceResumeObjectsAtomically).not.toHaveBeenCalled();
  });

  it('uploads under the caller userId and reports an invalidated enhanced copy', async () => {
    const res = await POST(formWith(pdfFile()) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      path: `${USER_ID}/resume-original.pdf`,
      extractionWarning: null,
      enhancedInvalidated: true,
    });
    expect(h.replaceResumeObjectsAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        clearFields: ['resumeEnhancedPath'],
      }),
    );
    expect(h.awardPoints).toHaveBeenCalledWith(USER_ID, 'resume_uploaded', 'first-upload');
  });

  it('returns 409 when another session changed the resume', async () => {
    h.replaceResumeObjectsAtomically.mockRejectedValue({ code: 'P2034' });
    const res = await POST(formWith(pdfFile()) as never);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'Your resume changed in another session. Reload and try again.',
    });
  });

  it('returns 500 with storage copy when the upload-phase error names a missing bucket', async () => {
    h.replaceResumeObjectsAtomically.mockRejectedValue(
      new AtomicResumeObjectSwapError('upload', 'Bucket does not exist', 'resumeOriginalPath'),
    );
    const res = await POST(formWith(pdfFile()) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Storage is not configured. Create the member-resumes bucket in Supabase (Storage).',
    });
  });

  it('returns 500 when the swap throws outside the upload phase', async () => {
    h.replaceResumeObjectsAtomically.mockRejectedValue(new Error('db down'));
    const res = await POST(formWith(pdfFile()) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Failed to process upload' });
  });
});
