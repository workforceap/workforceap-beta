import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getProfileRole: vi.fn(),
}));

vi.mock('@/lib/auth/roles', () => ({
  getProfileRole: mocks.getProfileRole,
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

import { denyUnlessMemberAiSelfServe } from '@/lib/auth/requireMemberAiAccess';

describe('denyUnlessMemberAiSelfServe', () => {
  beforeEach(() => {
    mocks.getProfileRole.mockReset();
  });

  it('allows members', async () => {
    mocks.getProfileRole.mockResolvedValue('member');
    await expect(denyUnlessMemberAiSelfServe('member-1')).resolves.toBeNull();
  });

  it('forbids employers and counselors running the tool on themselves', async () => {
    mocks.getProfileRole.mockResolvedValue('employer');
    const employer = await denyUnlessMemberAiSelfServe('emp-1');
    expect(employer?.status).toBe(403);

    mocks.getProfileRole.mockResolvedValue('counselor');
    const counselor = await denyUnlessMemberAiSelfServe('c-1');
    expect(counselor?.status).toBe(403);
  });
});
