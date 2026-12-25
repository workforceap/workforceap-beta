import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { createTranslator, type AbstractIntlMessages } from 'next-intl';
import en from '@/messages/en.json';
import es from '@/messages/es.json';

const catalogs: Record<string, unknown> = { en, es };
const activeLocale = vi.hoisted(() => ({ value: 'en' }));
const live = vi.hoisted(() => ({ fetch: vi.fn(), audit: { value: false } }));

/**
 * /dashboard/missions resolves the member's program through the shared
 * dashboard helper (CourseEnrollment-aware), not the legacy
 * User.enrolledProgram column, and renders the shared SkillMissionEmpty
 * shell when no mission summary exists. Formerly asserted by reading the
 * page source in lib/member/skillMissionEmptyState.test.ts.
 */
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));
vi.mock('next-intl/server', () => ({
  getTranslations: vi.fn(async (namespace: string) =>
    createTranslator({ locale: activeLocale.value, messages: catalogs[activeLocale.value] as AbstractIntlMessages, namespace }),
  ),
}));
vi.mock('@/app/seo', () => ({ buildPageMetadataAsync: vi.fn(async (input: unknown) => input) }));
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers(live.audit.value ? { 'x-workforceap-read-only-audit': '1' } : {})),
}));
vi.mock('@/lib/coursera/learnerProgress', () => ({ fetchLearnerProgressFromB4B: live.fetch }));
vi.mock('@/lib/auth/server', () => ({ getUser: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ prisma: { user: { findUnique: vi.fn() } } }));
vi.mock('@/lib/member/getActiveProgramForDashboard', () => ({ getActiveProgramForDashboard: vi.fn() }));
vi.mock('@/lib/member/skillMissions', () => ({ loadSkillMissionSummary: vi.fn() }));
vi.mock('@/components/portal/SkillMissionPanel', () => ({ default: () => <div>Mission panel fixture</div> }));

import SkillMissionsPage, { generateMetadata } from '@/app/(portal)/dashboard/missions/page';
import { getUser } from '@/lib/auth/server';
import { prisma } from '@/lib/db/prisma';
import { getActiveProgramForDashboard } from '@/lib/member/getActiveProgramForDashboard';
import { loadSkillMissionSummary } from '@/lib/member/skillMissions';

const view = (overrides: Partial<Awaited<ReturnType<typeof getActiveProgramForDashboard>>> = {}) => ({
  activeProgramSlug: null,
  primaryProgramSlug: null,
  allEnrollments: [],
  programTitle: null,
  legacyEnrolledProgramMismatch: false,
  noProgram: false,
  staffPreview: false,
  ...overrides,
});

describe('/dashboard/missions page', () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    activeLocale.value = 'en';
    live.fetch.mockReset();
    live.audit.value = false;
    vi.mocked(getUser).mockResolvedValue({ id: 'user-1' } as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ courseProgress: [] } as never);
    vi.mocked(loadSkillMissionSummary).mockResolvedValue(null);
  });

  it('sends an unenrolled member to choose a program, resolving enrollment through the dashboard helper', async () => {
    vi.mocked(getActiveProgramForDashboard).mockResolvedValue(view());

    render(await SkillMissionsPage());

    expect(getActiveProgramForDashboard).toHaveBeenCalledWith({ userId: 'user-1' });
    // The page's own Prisma read only fetches course progress; enrollment truth
    // comes from the helper, never from User.enrolledProgram.
    const select = vi.mocked(prisma.user.findUnique).mock.calls[0]![0]!.select as Record<string, unknown>;
    expect(select).not.toHaveProperty('enrolledProgram');
    expect(screen.getByRole('heading', { name: 'No program enrolled' })).toBeInTheDocument();
    // No program is a first step (choose one); the shell is the one KitEmptyState in a kit card.
    const empty = document.querySelector<HTMLElement>('.wa-kit-empty')!;
    expect(empty.dataset.kind).toBe('first');
    expect(empty.dataset.tone).toBe('muted');
    expect(empty.closest('.wa-kit-card')).not.toBeNull();
    const cta = screen.getByRole('link', { name: 'Choose program' });
    expect(cta).toHaveAttribute('href', '/dashboard/program');
    expect(cta.className).toContain('wa-kit-cta');
  });

  it('keeps an enrolled member on training when the catalog has no missions yet', async () => {
    vi.mocked(getActiveProgramForDashboard).mockResolvedValue(
      view({
        activeProgramSlug: 'ai-professional-practitioner-certificate',
        primaryProgramSlug: 'ai-professional-practitioner-certificate',
        programTitle: 'AI Professional Practitioner Certificate',
        allEnrollments: [
          { id: 'enr-1', programSlug: 'ai-professional-practitioner-certificate', isPrimary: true, enrolledAt: new Date('2026-04-01T00:00:00Z'), curriculumVersion: 'legacy-v1' } as never,
        ],
      }),
    );

    render(await SkillMissionsPage());

    expect(loadSkillMissionSummary).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', programSlug: 'ai-professional-practitioner-certificate', curriculumVersion: 'legacy-v1' }),
    );
    expect(screen.getByRole('heading', { name: 'No missions for AI Professional Practitioner Certificate yet' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Continue training' })).toHaveAttribute('href', '/dashboard/program');
    // Enrolled without catalog missions: not available yet (info), not a first step.
    const empty = document.querySelector<HTMLElement>('.wa-kit-empty')!;
    expect(empty.dataset.kind).toBe('unavailable');
    expect(empty.dataset.tone).toBe('info');
    expect(empty).not.toHaveAttribute('role');
    expect(screen.queryByRole('link', { name: 'Choose program' })).toBeNull();
  });

  it('does not offer a graded mission from an unassigned staff preview', async () => {
    vi.mocked(getActiveProgramForDashboard).mockResolvedValue(view({ activeProgramSlug: 'preview', staffPreview: true }));
    render(await SkillMissionsPage());
    expect(loadSkillMissionSummary).toHaveBeenCalledWith(expect.objectContaining({ programSlug: null, completedCourseSlugs: [] }));
  });

  it('shows missions with a synced-progress notice for Coursera progress-backed learners awaiting formal enrollment', async () => {
    const programSlug = 'comptia-network-and-security-professional-certificate';
    vi.mocked(getActiveProgramForDashboard).mockResolvedValue(
      view({
        activeProgramSlug: programSlug,
        programTitle: 'Network+ & Security+ Certification Prep',
        noProgram: true,
      }),
    );
    vi.mocked(loadSkillMissionSummary).mockResolvedValue({
      totalMissions: 18,
      passedCount: 1,
      readyCount: 2,
      retryCount: 0,
      missions: [],
    } as never);

    render(await SkillMissionsPage());

    expect(loadSkillMissionSummary).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', programSlug, curriculumVersion: 'legacy-v1' }),
    );
    expect(screen.getByText('Mission panel fixture')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Your Coursera progress is saved.');
    expect(screen.queryByRole('heading', { name: 'No program enrolled' })).toBeNull();
  });

  it('uses provider identity and the newest same-organization collection result', async () => {
    const programSlug = 'cybersecurity-professional-certificate-google';
    vi.mocked(getActiveProgramForDashboard).mockResolvedValue(view({ activeProgramSlug: programSlug }));
    const raw = {
      organizationId: 'org-a', programSlug, collectionId: '81uci',
      isCompleted: true, isRemovedFromProgram: false,
    };
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      organizationId: 'org-a',
      courseProgress: [{ programSlug, courseId: 'new-id', courseSlug: 'reused' }],
      courseraCourseProgress: [
        { ...raw, courseraCourseId: 'Course~retired', isRemovedFromProgram: true },
        { ...raw, courseraCourseId: 'retired' },
        { ...raw, courseraCourseId: 'foreign', organizationId: 'org-b' },
        { ...raw, courseraCourseId: 'other-track', collectionId: 'sxbNZ' },
        { ...raw, courseraCourseId: 'Course~linux' },
      ],
    } as never);
    render(await SkillMissionsPage());
    expect(loadSkillMissionSummary).toHaveBeenCalledWith(expect.objectContaining({
      completedCourseSlugs: [], completedCourseraCourseIds: ['new-id', 'linux'],
    }));
  });

  it('renders the mission panel instead of the empty shell when a summary exists', async () => {
    vi.mocked(getActiveProgramForDashboard).mockResolvedValue(
      view({ activeProgramSlug: 'comptia-a-professional-certificate', programTitle: 'CompTIA A+' }),
    );
    vi.mocked(loadSkillMissionSummary).mockResolvedValue({ missions: [] } as never);

    render(await SkillMissionsPage());

    expect(screen.getByText('Mission panel fixture')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Choose program|Continue training/ })).toBeNull();
  });

  it('puts one sentence from the member own counts under the title', async () => {
    vi.mocked(getActiveProgramForDashboard).mockResolvedValue(
      view({ activeProgramSlug: 'comptia-a-professional-certificate', programTitle: 'CompTIA A+' }),
    );
    vi.mocked(loadSkillMissionSummary).mockResolvedValue({
      totalMissions: 8, passedCount: 3, readyCount: 2, retryCount: 1, missions: [],
    } as never);

    render(await SkillMissionsPage());

    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByText('3 of 8 missions passed. 2 ready to start.')).toBeInTheDocument();
  });

  it('renders the title, sentence and empty state in the member locale, with the same numbers', async () => {
    activeLocale.value = 'es';
    vi.mocked(getActiveProgramForDashboard).mockResolvedValue(
      view({ activeProgramSlug: 'comptia-a-professional-certificate', programTitle: 'CompTIA A+' }),
    );
    vi.mocked(loadSkillMissionSummary).mockResolvedValue({
      totalMissions: 8, passedCount: 3, readyCount: 2, retryCount: 1, missions: [],
    } as never);

    render(await SkillMissionsPage());
    expect(screen.getByRole('heading', { level: 1, name: 'Misiones de habilidades' })).toBeInTheDocument();
    expect(screen.getByText('3 de 8 misiones aprobadas. 2 listas para empezar.')).toBeInTheDocument();

    cleanup();
    vi.mocked(loadSkillMissionSummary).mockResolvedValue(null);
    vi.mocked(getActiveProgramForDashboard).mockResolvedValue(view());
    render(await SkillMissionsPage());
    expect(screen.getByRole('heading', { name: 'Sin programa inscrito' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Elegir programa' })).toHaveAttribute('href', '/dashboard/program');
  });

  it('titles the page from messages in the member locale', async () => {
    expect(await generateMetadata()).toMatchObject({ title: 'Skill Missions', path: '/dashboard/missions' });
    activeLocale.value = 'es';
    expect(await generateMetadata()).toMatchObject({ title: 'Misiones de habilidades', path: '/dashboard/missions' });
  });

  it('sends a signed-out visitor to sign in and back to missions', async () => {
    vi.mocked(getUser).mockResolvedValue(null as never);
    await expect(SkillMissionsPage()).rejects.toThrow('REDIRECT:/login?redirectTo=/dashboard/missions');
    expect(loadSkillMissionSummary).not.toHaveBeenCalled();
  });

  describe('live Coursera completions', () => {
    const programSlug = 'it-support-and-entry-level-cyber-security-certificate';
    const COURSE = 'f6gZrWUIEe2piwrmyBNtEQ';
    const OTHER = 'PeAVvmUJEe2NnA4jep2fLw';
    const row = (over: Record<string, unknown> = {}) => ({
      organizationId: 'org-a', programSlug, collectionId: 'tEMYo', courseraCourseId: COURSE,
      isCompleted: false, isRemovedFromProgram: false, ...over,
    });
    const liveMap = () => new Map([[COURSE, {
      contentId: COURSE, contentType: 'Course' as const, collectionId: 'tEMYo',
      programId: 'TpIlAogTQ8-SJQKIE8PP9w', isCompleted: true, overallProgress: 100, lastActivityAt: null,
    }]]);
    const setup = (rows: unknown[], email: string | null = 'learner@example.com') => {
      vi.mocked(getUser).mockResolvedValue({ id: 'user-1', email } as never);
      vi.mocked(getActiveProgramForDashboard).mockResolvedValue(view({ activeProgramSlug: programSlug }));
      vi.mocked(prisma.user.findUnique).mockResolvedValue({
        organizationId: 'org-a', courseProgress: [], courseraCourseProgress: rows,
      } as never);
    };
    const passedIds = () => vi.mocked(loadSkillMissionSummary).mock.calls[0]![0].completedCourseraCourseIds;

    it('counts a live completion when the newest snapshot is incomplete, with the same call the API gate makes', async () => {
      setup([row()]);
      live.fetch.mockResolvedValueOnce(liveMap());
      render(await SkillMissionsPage());
      expect(passedIds()).toEqual([COURSE]);
      expect(live.fetch).toHaveBeenCalledWith('learner@example.com', { programId: 'TpIlAogTQ8-SJQKIE8PP9w', programSlug });
    });

    it('does not count a live completion for a course whose newest snapshot is removed', async () => {
      setup([row({ isRemovedFromProgram: true }), row({ isCompleted: true })]);
      live.fetch.mockResolvedValueOnce(liveMap());
      render(await SkillMissionsPage());
      expect(passedIds()).toEqual([]);
    });

    it('ignores another organization snapshot, removed or not', async () => {
      setup([row({ organizationId: 'org-b', isRemovedFromProgram: true })]);
      live.fetch.mockResolvedValueOnce(liveMap());
      render(await SkillMissionsPage());
      expect(passedIds()).toEqual([COURSE]);
    });

    it('renders with saved evidence when live Coursera fails or times out', async () => {
      setup([row({ courseraCourseId: OTHER, isCompleted: true })]);
      live.fetch.mockRejectedValueOnce(new Error('down'));
      render(await SkillMissionsPage());
      expect(passedIds()).toEqual([OTHER]);

      vi.mocked(loadSkillMissionSummary).mockClear();
      cleanup();
      vi.useFakeTimers();
      try {
        live.fetch.mockReturnValueOnce(new Promise(() => {}));
        const pending = SkillMissionsPage();
        await vi.advanceTimersByTimeAsync(1100);
        render(await pending);
      } finally {
        vi.useRealTimers();
      }
      expect(passedIds()).toEqual([OTHER]);
    });

    it('skips the live call when saved evidence already unlocks every mission', async () => {
      const all = ['76WGD1CXEe6T2Q7n3ko4Dw', 'R6HowJ7zEfCQWhJnHfeigQ', 'zKDPJ53-EfCozQ6GZcbqBQ', 'YlfzdXJKEeyKjA79ESMRTQ',
        'sgUmXKaiEfCPbwr_73Z1yw', COURSE, OTHER, '0FMl8S8GEemvsQrYkluC5g', 'ZTCxCE0jEfGWtRJ02S6Hnw',
        'Ns_65Av8EfGaeQr_0lkuzQ', 'dkcUhxxaEfGQ2w5GCXwtVw', 'J_dVmgTOEfCd-gr_6GMchQ'];
      setup(all.map((id) => row({ courseraCourseId: id, isCompleted: true })));
      render(await SkillMissionsPage());
      expect(live.fetch).not.toHaveBeenCalled();
    });

    it('makes no live call in a read-only audit, without an email, or in staff preview', async () => {
      setup([row()]);
      live.audit.value = true;
      render(await SkillMissionsPage());
      expect(live.fetch).not.toHaveBeenCalled();
      expect(passedIds()).toEqual([]);

      live.audit.value = false;
      setup([row()], null);
      render(await SkillMissionsPage());
      expect(live.fetch).not.toHaveBeenCalled();

      setup([row()]);
      vi.mocked(getActiveProgramForDashboard).mockResolvedValue(view({ activeProgramSlug: 'preview', staffPreview: true }));
      render(await SkillMissionsPage());
      expect(live.fetch).not.toHaveBeenCalled();
    });
  });

  it('reads the signed-in member only', async () => {
    vi.mocked(getActiveProgramForDashboard).mockResolvedValue(view());
    render(await SkillMissionsPage());
    expect(vi.mocked(prisma.user.findUnique).mock.calls[0]![0]!.where).toEqual({ id: 'user-1' });
  });
});
