import { describe, expect, it, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  isSubgroupLeader: vi.fn(),
  isAdmin: vi.fn(),
  redirect: vi.fn((href: string) => {
    throw new Error(`REDIRECT:${href}`);
  }),
}));

vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/auth/roles', () => ({
  isSubgroupLeader: mocks.isSubgroupLeader,
  isAdmin: mocks.isAdmin,
}));
vi.mock('next/navigation', () => ({ redirect: mocks.redirect }));

import LeaderLayout from '@/app/(portal)/leader/layout';

describe('leader layout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends signed-out visitors to login', async () => {
    mocks.getUser.mockResolvedValue(null);
    await expect(LeaderLayout({ children: 'ok' })).rejects.toThrow('REDIRECT:/login?redirectTo=/leader/dashboard');
  });

  it('sends signed-in non-leaders away from the dashboard', async () => {
    mocks.getUser.mockResolvedValue({ id: 'member-1' });
    mocks.isSubgroupLeader.mockResolvedValue(false);
    mocks.isAdmin.mockResolvedValue(false);
    await expect(LeaderLayout({ children: 'ok' })).rejects.toThrow('REDIRECT:/dashboard');
  });

  it('renders for a subgroup leader', async () => {
    mocks.getUser.mockResolvedValue({ id: 'leader-1' });
    mocks.isSubgroupLeader.mockResolvedValue(true);
    mocks.isAdmin.mockResolvedValue(false);
    await expect(LeaderLayout({ children: 'ok' })).resolves.toBe('ok');
  });
});
