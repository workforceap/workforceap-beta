// @vitest-environment node
/**
 * GET /api/member/profile-photo signs the caller's stored photo. DELETE
 * removes that object then clears the caller profile path. Unsigned is 401.
 * A missing path currently no-ops without touching storage (pinned).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  getMemberProfilePhotoSignedUrl: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  invalidateMemberState: vi.fn(),
  auditLog: vi.fn(),
  logAuditEvent: vi.fn(),
}));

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

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/portal/memberProfilePhotoUrl', () => ({
  getMemberProfilePhotoSignedUrl: h.getMemberProfilePhotoSignedUrl,
}));

vi.mock('@/lib/supabase-admin', () => ({
  getSupabaseAdmin: () => ({
    storage: { from: () => ({ remove: h.remove }) },
  }),
}));

vi.mock('@/lib/member/getMemberState', () => ({
  invalidateMemberState: h.invalidateMemberState,
}));

vi.mock('@/lib/audit', () => ({
  auditLog: h.auditLog,
}));

vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: h.logAuditEvent,
}));

vi.mock('@/lib/db/prisma', () => {
  const prisma = {
    $transaction: vi.fn(async (arg: unknown) =>
      typeof arg === 'function' ? (arg as (tx: typeof prisma) => unknown)(prisma) : Promise.all(arg as unknown[]),
    ),
    profile: { findUnique: h.findUnique, update: h.update },
  };
  return { prisma };
});

const { GET, DELETE } = await import('@/app/api/member/profile-photo/route');

function photoRequest() {
  return new Request('http://localhost/api/member/profile-photo');
}

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const PHOTO_PATH = `profile-photos/${USER_ID}/photo.webp`;

describe('GET /api/member/profile-photo', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.getMemberProfilePhotoSignedUrl.mockResolvedValue('https://signed.example/photo.webp');
  });

  it('returns 401 before the signed-URL read when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(photoRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.getMemberProfilePhotoSignedUrl).not.toHaveBeenCalled();
  });

  it('signs the caller userId only and reports a 3600s TTL', async () => {
    const res = await GET(photoRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      url: 'https://signed.example/photo.webp',
      expiresIn: 3600,
    });
    expect(h.getMemberProfilePhotoSignedUrl).toHaveBeenCalledWith(USER_ID);
  });

  it('returns expiresIn null when the caller has no photo', async () => {
    h.getMemberProfilePhotoSignedUrl.mockResolvedValue(null);
    const res = await GET(photoRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: null, expiresIn: null });
  });

  it('returns 500 when the signed-URL helper throws', async () => {
    h.getMemberProfilePhotoSignedUrl.mockRejectedValue(new Error('storage down'));
    const res = await GET(photoRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});

describe('DELETE /api/member/profile-photo', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getUser.mockResolvedValue({ id: USER_ID });
    h.findUnique.mockResolvedValue({ profilePhotoPath: PHOTO_PATH });
    h.remove.mockResolvedValue({ error: null });
    h.update.mockResolvedValue({});
    h.invalidateMemberState.mockResolvedValue(undefined);
    h.auditLog.mockResolvedValue(undefined);
    h.logAuditEvent.mockResolvedValue(undefined);
  });

  it('returns 401 before the profile read when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await DELETE(photoRequest() as never);
    expect(res.status).toBe(401);
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
  });

  it('no-ops without storage when the caller has no photo path (pinned)', async () => {
    h.findUnique.mockResolvedValue({ profilePhotoPath: '  ' });
    const res = await DELETE(photoRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.findUnique).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      select: { profilePhotoPath: true },
    });
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('removes the stored object then clears the caller profile path', async () => {
    const res = await DELETE(photoRequest() as never);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(h.remove).toHaveBeenCalledWith([PHOTO_PATH]);
    expect(h.update).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      data: { profilePhotoPath: null },
    });
    expect(h.invalidateMemberState).toHaveBeenCalledWith(USER_ID);
  });

  it('returns 500 without clearing the profile when storage remove fails', async () => {
    h.remove.mockResolvedValue({ error: { message: 'Bucket does not exist' } });
    const res = await DELETE(photoRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'Storage is not configured. Create the member-files bucket in Supabase Storage.',
    });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns 500 when the profile read throws', async () => {
    h.findUnique.mockRejectedValue(new Error('db down'));
    const res = await DELETE(photoRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
