// @vitest-environment node
/**
 * POST /api/counselor/members/[memberId]/resume/docx-html converts a staff-
 * scoped member Word resume. Unsigned is 401. Foreign members 403 before
 * profile/storage. A path outside `{memberId}/…` is 409.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  staffAccess: vi.fn(),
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

vi.mock('@/lib/counselor/staffMemberAccess', () => ({
  assertStaffCanAccessMemberRecord: h.staffAccess,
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

const { POST } = await import('@/app/api/counselor/members/[memberId]/resume/docx-html/route');

const STAFF_ID = '550e8400-e29b-41d4-a716-446655440010';
const MEMBER_ID = '550e8400-e29b-41d4-a716-446655440001';
const OWNED_PATH = `${MEMBER_ID}/resume-original.docx`;

function postRequest(memberId = MEMBER_ID, variant?: string) {
  const url = new URL(`http://localhost/api/counselor/members/${memberId}/resume/docx-html`);
  if (variant) url.searchParams.set('variant', variant);
  return new NextRequest(url, { method: 'POST' });
}

const params = (memberId = MEMBER_ID) => ({ params: Promise.resolve({ memberId }) });

describe('POST /api/counselor/members/[memberId]/resume/docx-html leftover storage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({ id: STAFF_ID });
    h.staffAccess.mockResolvedValue(true);
    h.profileFindUnique.mockResolvedValue({
      resumeOriginalPath: OWNED_PATH,
      resumeEnhancedPath: `${MEMBER_ID}/resume-enhanced.docx`,
    });
    h.download.mockResolvedValue({
      data: { arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer },
      error: null,
    });
    h.extractText.mockResolvedValue('Pat Rivera\nHelp desk technician with inventory experience.');
  });

  it('returns 401 before staff access when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await POST(postRequest(), params());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.staffAccess).not.toHaveBeenCalled();
    expect(h.profileFindUnique).not.toHaveBeenCalled();
  });

  it('returns 403 without profile when staff cannot access the member', async () => {
    h.staffAccess.mockResolvedValue(false);
    const res = await POST(postRequest(), params());
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden' });
    expect(h.staffAccess).toHaveBeenCalledWith(STAFF_ID, MEMBER_ID);
    expect(h.profileFindUnique).not.toHaveBeenCalled();
    expect(h.download).not.toHaveBeenCalled();
  });

  it('loads the member profile after staff access and converts the owned path', async () => {
    const res = await POST(postRequest(), params());
    expect(res.status).toBe(200);
    expect(h.staffAccess).toHaveBeenCalledWith(STAFF_ID, MEMBER_ID);
    expect(h.profileFindUnique).toHaveBeenCalledWith({
      where: { userId: MEMBER_ID },
      select: { resumeOriginalPath: true, resumeEnhancedPath: true },
    });
    expect(h.download).toHaveBeenCalledWith(OWNED_PATH);
    const body = await res.json();
    expect(body.html).toContain('Pat Rivera');
  });

  it('returns 409 without storage when the stored path is not member-owned', async () => {
    h.profileFindUnique.mockResolvedValue({
      resumeOriginalPath: `${STAFF_ID}/resume-original.docx`,
      resumeEnhancedPath: null,
    });
    const res = await POST(postRequest(), params());
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Resume record is invalid' });
    expect(h.download).not.toHaveBeenCalled();
  });

  it('returns 502 with the counselor copy when storage download fails', async () => {
    h.download.mockResolvedValue({ data: null, error: { message: 'not found' } });
    const res = await POST(postRequest(), params());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'Could not load file' });
  });

  it('returns 500 when staff access throws', async () => {
    h.staffAccess.mockRejectedValue(new Error('db down'));
    const res = await POST(postRequest(), params());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
    expect(h.download).not.toHaveBeenCalled();
  });
});
