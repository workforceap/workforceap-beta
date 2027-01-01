// @vitest-environment node
/**
 * POST /api/ai/extract-resume-text extracts text from an uploaded resume.
 * Unsigned is 401. Over-quota is 429 before parse. Invalid form / missing
 * file is 400. Shared validation codes 400. Inner throw 500 without echoing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  class ResumeUploadValidationError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.name = 'ResumeUploadValidationError';
      this.code = code;
    }
  }
  return {
    getUser: vi.fn(),
    denyMemberAi: vi.fn(),
    checkAIToolRateLimit: vi.fn(),
    prepareResumeUpload: vi.fn(),
    ResumeUploadValidationError,
  };
});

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

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

// Who may use the tool is covered in tests/lib/member-ai-self-serve.spec.ts.
vi.mock('@/lib/auth/requireMemberAiAccess', () => ({
  denyUnlessMemberAiSelfServeOrAdmin: h.denyMemberAi,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkAIToolRateLimit: h.checkAIToolRateLimit,
}));

vi.mock('@/lib/resume/prepareResumeUpload', () => ({
  prepareResumeUpload: h.prepareResumeUpload,
  ResumeUploadValidationError: h.ResumeUploadValidationError,
}));

const { POST } = await import('@/app/api/ai/extract-resume-text/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';

function postRequest(formData?: FormData | 'throw') {
  if (formData === 'throw') {
    return {
      formData: async () => {
        throw new Error('not multipart');
      },
    } as unknown as Request;
  }
  if (formData) {
    return { formData: async () => formData } as unknown as Request;
  }
  return new Request('http://localhost/api/ai/extract-resume-text', { method: 'POST' });
}

describe('POST /api/ai/extract-resume-text leftover gates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.denyMemberAi.mockResolvedValue(null);
    h.checkAIToolRateLimit.mockResolvedValue({ success: true });
    h.prepareResumeUpload.mockResolvedValue({
      text: 'Pat Rivera\nHelp desk specialist.',
      extractionWarning: null,
    });
  });

  it('returns 401 before rate-limit when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.prepareResumeUpload).not.toHaveBeenCalled();
  });

  it('stops at a member-access refusal before quota or spend', async () => {
    h.denyMemberAi.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
    );
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(403);
    expect(h.denyMemberAi).toHaveBeenCalledWith(USER_ID);
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
    expect(h.prepareResumeUpload).not.toHaveBeenCalled();
  });

  it('returns 429 before parse when over quota', async () => {
    h.checkAIToolRateLimit.mockResolvedValue({ success: false });
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: 'Rate limit exceeded' });
    expect(h.checkAIToolRateLimit).toHaveBeenCalledWith(USER_ID);
    expect(h.prepareResumeUpload).not.toHaveBeenCalled();
  });

  it('returns 400 on invalid form data without extraction', async () => {
    const res = await POST(postRequest('throw') as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid form data' });
    expect(h.prepareResumeUpload).not.toHaveBeenCalled();
  });

  it('returns 400 when the file field is missing', async () => {
    const form = { get: () => null } as unknown as FormData;
    const res = await POST(postRequest(form) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'No file provided' });
    expect(h.prepareResumeUpload).not.toHaveBeenCalled();
  });

  it('returns the shared validation code without extraction when the file is rejected', async () => {
    const file = { name: 'resume.doc', type: 'application/msword', size: 1024 };
    h.prepareResumeUpload.mockRejectedValue(
      new h.ResumeUploadValidationError('legacy_doc_unsupported', 'Legacy .doc files are not supported.'),
    );
    const form = { get: (key: string) => (key === 'file' ? file : null) } as unknown as FormData;
    const res = await POST(postRequest(form) as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Legacy .doc files are not supported.',
      code: 'legacy_doc_unsupported',
    });
  });

  it('extracts text for the caller without echoing inner errors', async () => {
    const file = { name: 'resume.txt', type: 'text/plain', size: 40 };
    const form = { get: (key: string) => (key === 'file' ? file : null) } as unknown as FormData;
    const res = await POST(postRequest(form) as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      text: 'Pat Rivera\nHelp desk specialist.',
      extractionWarning: null,
    });
    expect(h.prepareResumeUpload).toHaveBeenCalledWith(file);
  });

  it('returns 500 without echoing when extraction throws', async () => {
    h.prepareResumeUpload.mockRejectedValue(new Error('EXTRACTOR_SECRET'));
    const file = { name: 'resume.pdf', type: 'application/pdf', size: 40 };
    const form = { get: (key: string) => (key === 'file' ? file : null) } as unknown as FormData;
    const res = await POST(postRequest(form) as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Could not extract text from file. Try pasting instead.',
    });
  });

  it('returns 500 Internal server error when getUser throws', async () => {
    h.getUser.mockRejectedValue(new Error('auth down'));
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.checkAIToolRateLimit).not.toHaveBeenCalled();
  });
});
