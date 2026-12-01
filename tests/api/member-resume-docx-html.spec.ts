// @vitest-environment node
/**
 * POST /api/member/resume/docx-html previews the caller's own Word resume.
 * A path that is not `{userId}/...` is 409 before storage download. Enhanced
 * text is sanitized; a foreign object's bytes must not be fetched.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  findUnique: vi.fn(),
  download: vi.fn(),
  extractTextFromResumeBuffer: vi.fn(),
}));

vi.mock('next/server', () => {
  class MockNextRequest extends Request {
    get nextUrl() {
      return new URL(this.url);
    }
  }
  class MockNextResponse extends Response {
    static json(body: unknown, init?: ResponseInit) {
      return new Response(JSON.stringify(body), {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
      });
    }
  }
  return { NextRequest: MockNextRequest, NextResponse: MockNextResponse };
});

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    profile: { findUnique: h.findUnique },
  },
}));

vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    storage: { from: () => ({ download: h.download }) },
  }),
}));

vi.mock('@/lib/resume/extractTextFromResumeBuffer', () => ({
  extractTextFromResumeBuffer: h.extractTextFromResumeBuffer,
}));

const { NextRequest } = await import('next/server');
const { POST } = await import('@/app/api/member/resume/docx-html/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const OWN_PATH = `${USER_ID}/resume-original.docx`;
const FOREIGN_PATH = 'other-user/resume-original.docx';

function postRequest(variant?: string) {
  const url = new URL('http://localhost/api/member/resume/docx-html');
  if (variant) url.searchParams.set('variant', variant);
  return new NextRequest(url, { method: 'POST' });
}

describe('POST /api/member/resume/docx-html', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID, email: 'pat@example.test' });
    h.findUnique.mockResolvedValue({
      resumeOriginalPath: OWN_PATH,
      resumeEnhancedPath: `${USER_ID}/resume-enhanced.docx`,
    });
    h.download.mockResolvedValue({
      data: { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer },
      error: null,
    });
    h.extractTextFromResumeBuffer.mockResolvedValue('Pat Example\nHelp desk lead');
  });

  it('returns 401 without reading a profile when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.download).not.toHaveBeenCalled();
  });

  it('returns 404 without storage download when the original path is missing', async () => {
    h.findUnique.mockResolvedValue({ resumeOriginalPath: null, resumeEnhancedPath: null });
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'No file for this variant' });
    expect(h.download).not.toHaveBeenCalled();
  });

  it('returns 409 without storage download when the path is not owned by the caller', async () => {
    h.findUnique.mockResolvedValue({
      resumeOriginalPath: FOREIGN_PATH,
      resumeEnhancedPath: null,
    });
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Resume record is invalid' });
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      select: { resumeOriginalPath: true, resumeEnhancedPath: true },
    });
    expect(h.download).not.toHaveBeenCalled();
  });

  it('returns 400 without storage download when the owned path is not a Word document', async () => {
    h.findUnique.mockResolvedValue({
      resumeOriginalPath: `${USER_ID}/resume-original.pdf`,
      resumeEnhancedPath: null,
    });
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Not a Word document' });
    expect(h.download).not.toHaveBeenCalled();
  });

  it('downloads the caller-owned original and returns escaped preview HTML', async () => {
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(200);
    expect(h.download).toHaveBeenCalledWith(OWN_PATH);
    expect(h.extractTextFromResumeBuffer).toHaveBeenCalledWith(expect.any(Buffer), 'docx');
    const body = await res.json();
    expect(body.html).toContain('Pat Example');
    expect(body.html).toContain('<pre');
  });

  it('returns 502 when storage download fails', async () => {
    h.download.mockResolvedValue({ data: null, error: { message: 'not found' } });
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/Storage is not configured/i);
  });

  it('returns 422 when Word conversion throws', async () => {
    h.extractTextFromResumeBuffer.mockRejectedValue(new Error('corrupt'));
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatch(/Could not convert this document/i);
  });

  it('returns 422 for an enhanced variant with no substantive text', async () => {
    h.extractTextFromResumeBuffer.mockResolvedValue('   ');
    const res = await POST(postRequest('enhanced') as never);
    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatch(/not readable/i);
    expect(h.download).toHaveBeenCalledWith(`${USER_ID}/resume-enhanced.docx`);
  });

  it('returns 500 when the profile lookup throws', async () => {
    h.findUnique.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
