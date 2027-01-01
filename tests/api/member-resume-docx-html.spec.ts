// @vitest-environment node
/**
 * POST /api/member/resume/docx-html converts the caller's stored Word resume.
 * Unsigned is 401 before profile. A path outside `{userId}/…` is 409 without
 * storage. Enhanced text is HTML-escaped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  profileFindUnique: vi.fn(),
  download: vi.fn(),
  extractText: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({ storage: { from: () => ({ download: h.download }) } }),
}));

vi.mock('@/lib/resume/extractTextFromResumeBuffer', () => ({
  extractTextFromResumeBuffer: h.extractText,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    $transaction: vi.fn(async (arg: unknown) => {
      const { prisma } = await import('@/lib/db/prisma');
      return typeof arg === 'function' ? (arg as (tx: unknown) => unknown)(prisma) : Promise.all(arg as unknown[]);
    }),
    profile: { findUnique: h.profileFindUnique },
  },
}));

const { POST } = await import('@/app/api/member/resume/docx-html/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const OWNED_PATH = `${USER_ID}/resume-original.docx`;
const FOREIGN_PATH = 'other-user/resume-original.docx';

function postRequest(variant?: string) {
  const url = new URL('http://localhost/api/member/resume/docx-html');
  if (variant) url.searchParams.set('variant', variant);
  return new NextRequest(url, { method: 'POST' });
}

describe('POST /api/member/resume/docx-html leftover storage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.profileFindUnique.mockResolvedValue({
      resumeOriginalPath: OWNED_PATH,
      resumeEnhancedPath: `${USER_ID}/resume-enhanced.docx`,
    });
    h.download.mockResolvedValue({
      data: { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer },
      error: null,
    });
    h.extractText.mockResolvedValue('Pat Rivera\nHelp desk technician with inventory experience.');
  });

  it('returns 401 before profile when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.profileFindUnique).not.toHaveBeenCalled();
    expect(h.download).not.toHaveBeenCalled();
  });

  it('loads the caller profile and converts the owned original path', async () => {
    const res = await POST(postRequest());
    expect(res.status).toBe(200);
    expect(h.profileFindUnique).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      select: { resumeOriginalPath: true, resumeEnhancedPath: true },
    });
    expect(h.download).toHaveBeenCalledWith(OWNED_PATH);
    const body = await res.json();
    expect(body.html).toContain('Pat Rivera');
    expect(body.html).toContain('resume-plain-text');
  });

  it('returns 404 without storage when the variant has no file', async () => {
    h.profileFindUnique.mockResolvedValue({
      resumeOriginalPath: null,
      resumeEnhancedPath: null,
    });
    const res = await POST(postRequest());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'No file for this variant' });
    expect(h.download).not.toHaveBeenCalled();
  });

  it('returns 409 without storage when the stored path is not caller-owned', async () => {
    h.profileFindUnique.mockResolvedValue({
      resumeOriginalPath: FOREIGN_PATH,
      resumeEnhancedPath: null,
    });
    const res = await POST(postRequest());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Resume record is invalid' });
    expect(h.download).not.toHaveBeenCalled();
  });

  it('returns 400 without storage when the file is not Word', async () => {
    h.profileFindUnique.mockResolvedValue({
      resumeOriginalPath: `${USER_ID}/resume-original.pdf`,
      resumeEnhancedPath: null,
    });
    const res = await POST(postRequest());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Not a Word document' });
    expect(h.download).not.toHaveBeenCalled();
  });

  it('HTML-escapes enhanced text', async () => {
    h.extractText.mockResolvedValue('Pat <script>alert(1)</script> Rivera and inventory work history.');
    const res = await POST(postRequest('enhanced'));
    expect(res.status).toBe(200);
    expect(h.download).toHaveBeenCalledWith(`${USER_ID}/resume-enhanced.docx`);
    const body = await res.json();
    expect(body.html).toContain('&lt;script&gt;');
    expect(body.html).not.toContain('<script>');
  });

  it('returns 502 when storage download fails', async () => {
    h.download.mockResolvedValue({ data: null, error: { message: 'not found' } });
    const res = await POST(postRequest());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: 'Storage is not configured. Create the member-resumes bucket in Supabase Storage.',
    });
  });

  it('returns 422 when conversion throws', async () => {
    h.extractText.mockRejectedValue(new Error('bad zip'));
    const res = await POST(postRequest());
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: 'Could not convert this document for preview. Try PDF or download the file.',
    });
  });

  it('returns 500 when profile read throws', async () => {
    h.profileFindUnique.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
