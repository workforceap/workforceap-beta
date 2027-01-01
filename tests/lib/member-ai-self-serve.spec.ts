import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getProfileRole: vi.fn(),
  isSuperAdmin: vi.fn(),
  isAdmin: vi.fn(),
}));

vi.mock('@/lib/auth/roles', () => ({
  getProfileRole: mocks.getProfileRole,
  isSuperAdmin: mocks.isSuperAdmin,
  isAdmin: mocks.isAdmin,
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

import {
  denyUnlessMemberAiSelfServe,
  denyUnlessMemberAiSelfServeOrAdmin,
} from '@/lib/auth/requireMemberAiAccess';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.isSuperAdmin.mockResolvedValue(false);
  mocks.isAdmin.mockResolvedValue(false);
});

describe('denyUnlessMemberAiSelfServe', () => {
  it('allows members', async () => {
    mocks.getProfileRole.mockResolvedValue('member');
    await expect(denyUnlessMemberAiSelfServe('member-1')).resolves.toBeNull();
  });

  it('allows a super admin, who may open the member dashboard', async () => {
    mocks.getProfileRole.mockResolvedValue('admin');
    mocks.isSuperAdmin.mockResolvedValue(true);
    await expect(denyUnlessMemberAiSelfServe('super-1')).resolves.toBeNull();
  });

  it('forbids employers, counselors and org admins running the tool on themselves', async () => {
    for (const role of ['employer', 'counselor', 'admin']) {
      mocks.getProfileRole.mockResolvedValue(role);
      mocks.isAdmin.mockResolvedValue(role === 'admin');
      const denied = await denyUnlessMemberAiSelfServe(`${role}-1`);
      expect(denied?.status, role).toBe(403);
    }
  });
});

describe('denyUnlessMemberAiSelfServeOrAdmin', () => {
  it('allows an org admin, for the Add Member wizard', async () => {
    mocks.getProfileRole.mockResolvedValue('admin');
    mocks.isAdmin.mockResolvedValue(true);
    await expect(denyUnlessMemberAiSelfServeOrAdmin('admin-1')).resolves.toBeNull();
  });

  it('allows members', async () => {
    mocks.getProfileRole.mockResolvedValue('member');
    await expect(denyUnlessMemberAiSelfServeOrAdmin('member-1')).resolves.toBeNull();
  });

  it('still forbids employers and counselors', async () => {
    for (const role of ['employer', 'counselor']) {
      mocks.getProfileRole.mockResolvedValue(role);
      const denied = await denyUnlessMemberAiSelfServeOrAdmin(`${role}-1`);
      expect(denied?.status, role).toBe(403);
    }
  });
});
