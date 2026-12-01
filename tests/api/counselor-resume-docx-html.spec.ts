// @vitest-environment node
/**
 * POST /api/counselor/members/[memberId]/resume/docx-html is a staff preview
 * of a member Word resume. Staff access is checked before the profile read.
 * A path that is not `{memberId}/...` is 409 before storage download.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  assertStaffCanAccessMemberRecord: vi.fn(),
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

vi.mock('@/lib/counselor/staffMemberAccess', () => ({
  assertStaffCanAccessMemberRecord: h.assertStaffCanAccessMemberRecord,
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
const { POST } = await import('@/app/api/counselor/members/[memberId]/resume/docx-html/route');

const STAFF_ID = '550e8400-e29b-41d4-a716-446655440099';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440001';
const OWN_PATH = `${MEMBER_ID}/resume-original.docx`;

function postRequest(memberId = MEMBER_ID, variant?: string) {
  const url = new URL(`http://localhost/api/counselor/members/${memberId}/resume/docx-html`);
  if (variant) url.searchParams.set('variant', variant);
  return new NextRequest(url, { method: 'POST' });
}

function params(memberId = MEMBER_ID) {
  return { params: Promise.resolve({ memberId }) };
}

describe('POST /api/counselor/members/[memberId]/resume/docx-html', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: STAFF_ID, email: 'counselor@example.test' });
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(true);
    h.findUnique.mockResolvedValue({
      resumeOriginalPath: OWN_PATH,
      resumeEnhancedPath: `${MEMBER_ID}/resume-enhanced.docx`,
    });
    h.download.mockResolvedValue({
      data: { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer },
      error: null,
    });
    h.extractTextFromResumeBuffer.mockResolvedValue('Pat Example\nHelp desk lead');
  });

  it('returns 401 without a staff access check when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest() as never, params());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.assertStaffCanAccessMemberRecord).not.toHaveBeenCalled();
    expect(h.findUnique).not.toHaveBeenCalled();
  });

  it('returns 403 without reading the profile when staff cannot access the member', async () => {
    h.assertStaffCanAccessMemberRecord.mockResolvedValue(false);
    const res = await POST(postRequest() as never, params());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.assertStaffCanAccessMemberRecord).toHaveBeenCalledWith(STAFF_ID, MEMBER_ID);
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.download).not.toHaveBeenCalled();
  });

  it('returns 404 without storage download when the original path is missing', async () => {
    h.findUnique.mockResolvedValue({ resumeOriginalPath: null, resumeEnhancedPath: null });
    const res = await POST(postRequest() as never, params());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'No file for this variant' });
    expect(h.download).not.toHaveBeenCalled();
  });

  it('returns 409 without storage download when the path is not owned by the member', async () => {
    h.findUnique.mockResolvedValue({
      resumeOriginalPath: 'other-user/resume-original.docx',
      resumeEnhancedPath: null,
    });
    const res = await POST(postRequest() as never, params());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Resume record is invalid' });
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { userId: MEMBER_ID },
      select: { resumeOriginalPath: true, resumeEnhancedPath: true },
    });
    expect(h.download).not.toHaveBeenCalled();
  });

  it('downloads the member-owned original after staff access and returns preview HTML', async () => {
    const res = await POST(postRequest() as never, params());
    expect(res.status).toBe(200);
    expect(h.download).toHaveBeenCalledWith(OWN_PATH);
    const body = await res.json();
    expect(body.html).toContain('Pat Example');
  });

  it('returns 502 when storage download fails', async () => {
    h.download.mockResolvedValue({ data: null, error: { message: 'missing' } });
    const res = await POST(postRequest() as never, params());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Could not load file' });
  });

  it('returns 500 when the profile lookup throws', async () => {
    h.findUnique.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest() as never, params());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
