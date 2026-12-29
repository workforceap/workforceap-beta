// @vitest-environment node
/**
 * GET /api/gdpr/export dumps the caller's rows. Unsigned is 401 before SQL.
 * Every pool is keyed by the caller userId (ai_job_matches uses student_id;
 * that column pin lives in member-route-malformed-input). Email PII is
 * returned. Do not add a failing include for omitted screening snapshots.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getUser: vi.fn(),
  profileFindUnique: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock('@/lib/db/withRequestGuc', () => ({
  withApiGuc: (handler: unknown) => handler,
}));

vi.mock('@/lib/auth/server', () => ({
  resolveAuthGucContext: vi.fn(),
  getUser: h.getUser,
}));

vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    profile: { findUnique: h.profileFindUnique },
    $queryRaw: h.queryRaw,
  },
}));

const { GET } = await import('@/app/api/gdpr/export/route');

const USER_ID = '550e8400-e29b-41d4-a716-446655440001';
const CREATED_AT = '2026-01-15T00:00:00.000Z';

function getRequest() {
  return new Request('http://localhost/api/gdpr/export');
}

function sqlText(call: unknown[]) {
  const strings = call[0] as TemplateStringsArray;
  return strings.join('?');
}

describe('GET /api/gdpr/export leftover identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getUser.mockResolvedValue({
      id: USER_ID,
      email: 'pat@example.test',
      created_at: CREATED_AT,
    });
    h.profileFindUnique.mockResolvedValue({ userId: USER_ID, phone: '5125550100' });
    h.queryRaw.mockResolvedValue([]);
  });

  it('returns 401 before SQL when unsigned', async () => {
    h.getUser.mockResolvedValue(null);
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'Unauthorized' });
    expect(h.profileFindUnique).not.toHaveBeenCalled();
    expect(h.queryRaw).not.toHaveBeenCalled();
  });

  it('keys every pool by the caller userId and returns email PII', async () => {
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(200);
    expect(h.profileFindUnique).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(h.queryRaw).toHaveBeenCalledTimes(14);
    for (const call of h.queryRaw.mock.calls) {
      expect(call[1]).toBe(USER_ID);
    }
    const sql = h.queryRaw.mock.calls.map((call) => sqlText(call));
    expect(sql.some((q) => q.includes('FROM applications') && q.includes('user_id'))).toBe(true);
    expect(sql.some((q) => q.includes('FROM messages') && q.includes('member_id'))).toBe(true);
    expect(sql.some((q) => q.includes('FROM counselor_notes') && q.includes('member_id'))).toBe(true);
    expect(sql.some((q) => q.includes('FROM ai_job_matches') && q.includes('student_id'))).toBe(true);
    const body = await res.json();
    expect(body.user).toEqual({
      id: USER_ID,
      email: 'pat@example.test',
      createdAt: CREATED_AT,
    });
    expect(body.profile).toEqual({ userId: USER_ID, phone: '5125550100' });
    expect(typeof body.exportDate).toBe('string');
  });

  it('returns 500 when a pool throws', async () => {
    h.queryRaw.mockRejectedValue(new Error('db down'));
    const res = await GET(getRequest() as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Internal server error' });
  });
});
