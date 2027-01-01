process.env.TZ = 'UTC';

import { renderToStaticMarkup } from 'react-dom/server';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withPortalIntl } from '@/tests/helpers/withPortalIntl';

/**
 * Admin audit gap map (wave 16): the admin member record reads as seven tabs
 * (Overview / Program / Eligibility / Placement / Messages / Notes / Activity)
 * instead of one long scroll.
 *
 * Server half: the page renders every panel (no second fetch), hides the
 * inactive ones, honours `?tab=`, keeps exactly one h1, keeps every existing
 * sub-panel exactly once (nothing dropped, nothing duplicated) and keeps the
 * `#placed-outcome` anchor inside the Placement panel.
 *
 * Client half: the kit Tabs island opens Placement when a `#placed-outcome`
 * deep link lands, and mirrors a switch to `?tab=` without navigating.
 */

const db = vi.hoisted(() => {
  const overrides: Record<string, (args: unknown) => Promise<unknown>> = {};
  const defaultFor = (method: string) => async () =>
    method === 'count' ? 0 : method === 'findMany' || method === 'groupBy' ? [] : null;
  const prisma = new Proxy({} as Record<string, unknown>, {
    get: (_t, model: string) =>
      new Proxy({}, {
        get: (_m, method: string) => (args: unknown) =>
          (overrides[`${model}.${method}`] ?? defaultFor(method))(args),
      }),
  });
  return { prisma, overrides };
});

const panelMock = vi.hoisted(() => (name: string) => ({ default: () => <div data-panel={name} /> }));
const routerRefresh = vi.hoisted(() => vi.fn());

const dialogMethods = ['showModal', 'close'] as const;
const originalDialogMethods = dialogMethods.map((name) => Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name));
beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: function (this: HTMLDialogElement) { this.setAttribute('open', ''); } });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: function (this: HTMLDialogElement) { this.removeAttribute('open'); } });
});
afterAll(() => dialogMethods.forEach((name, i) => {
  if (originalDialogMethods[i]) Object.defineProperty(HTMLDialogElement.prototype, name, originalDialogMethods[i]!);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: routerRefresh }),
  usePathname: () => window.location.pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
  redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); },
  notFound: () => { throw new Error('NOT_FOUND'); },
}));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/link', () => ({
  default: ({ children, href, className }: { children: React.ReactNode; href: string; className?: string }) => <a href={href} className={className}>{children}</a>,
}));
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));
vi.mock('@/app/seo', () => ({ buildPageMetadataAsync: async () => ({}) }));
vi.mock('@/lib/auth/server', () => ({ getUser: vi.fn(async () => ({ id: 'staff-1' })) }));
vi.mock('@/lib/tenant/adminPageScope', () => ({
  resolveAdminPageTenant: vi.fn(async () => ({ ok: true, superAdmin: true, orgId: 'org-1' })),
  withAdminPageScope: vi.fn(async (_scope: unknown, fn: (dbArg: unknown) => Promise<unknown>) => fn(db.prisma)),
  inheritUserOrg: () => ({}),
  inheritMemberOrg: () => ({}),
  inheritLeaderOrg: () => ({}),
  inheritInvitedByOrg: () => ({}),
}));
vi.mock('@/lib/db/prisma', () => ({ prisma: db.prisma }));
vi.mock('@/lib/workspace-email/provider', () => ({
  getWorkspaceEmailAvailability: () => ({ available: false, reason: 'Provider not configured' }),
}));
vi.mock('@/lib/platform/trainingEnrollmentGate', () => ({ isMemberWioaVerified: () => ({ ok: false, reason: 'not_reviewed' }) }));
vi.mock('@/lib/messages/counselorThread', () => ({
  compactStringIds: (ids: Array<string | null>) => ids.filter((id): id is string => typeof id === 'string'),
  getMessageAuthorName: () => 'Staff',
  getOrCreateMemberCounselorThread: vi.fn(async () => ({
    id: 'thread-1',
    memberId: 'member-1',
    counselorUserId: 'staff-1',
    memberLastReadAt: null,
    counselorLastReadAt: null,
  })),
  serializeMessage: (m: unknown) => m,
}));
vi.mock('@/lib/admin/applicantTriageLoad', () => ({ loadApplicantTriageByUserIds: vi.fn(async () => new Map()) }));
vi.mock('@/lib/wioa/reviewSnapshot', () => ({ loadWioaReviewSnapshots: vi.fn(async () => []) }));
vi.mock('@/lib/coursera/progressQueries', () => ({ loadLearnerProgressByUserId: vi.fn(async () => null) }));
vi.mock('@/lib/admin/boardOutcomes', () => ({ SMALL_SAMPLE_THRESHOLD: 10 }));
vi.mock('@/lib/admin/memberOutcomesSummary', () => ({
  getMemberOutcomesSummary: vi.fn(async () => ({
    placedLast90d: 3,
    placementRate: 40,
    membersEnrolled: 20,
    membersPlaced: 8,
    averageWeeksToPlacement: 6,
  })),
}));
vi.mock('@/lib/member/skillMissions', () => ({ loadSkillMissionSummary: vi.fn(async () => null) }));
vi.mock('@/components/portal/MemberProgressStrip', () => panelMock('progress-strip'));
vi.mock('@/app/admin/members/[id]/CreateSuccessToast', () => ({ default: () => null }));
vi.mock('@/app/admin/members/[id]/AdminMemberAiMatches', () => panelMock('ai-matches'));
vi.mock('@/components/admin/AdminMemberResumeSection', () => panelMock('resumes'));
vi.mock('@/components/admin/AssessmentAnswersReadonly', () => panelMock('assessment'));
vi.mock('@/components/admin/MemberDetailActions', () => ({
  default: ({ userId, programOptions, currentProgramSlug }: { userId: string; programOptions: unknown[] | null; currentProgramSlug: string | null }) => (
    <form data-panel="program-change" data-user-id={userId} data-options={programOptions === null ? 'fallback' : programOptions.length} data-current={currentProgramSlug ?? ''} />
  ),
}));
vi.mock('@/components/admin/MemberCourseraEnrollmentApproval', () => panelMock('coursera-approval'));
vi.mock('@/components/admin/AdminMemberConsentPanel', () => panelMock('consent'));
vi.mock('@/components/admin/AdminMemberDbActions', () => panelMock('db-actions'));
vi.mock('@/components/admin/AdminMemberQuickSummary', () => panelMock('quick-summary'));
vi.mock('@/components/admin/AdminMemberSendLinks', () => panelMock('send-links'));
vi.mock('@/components/admin/MemberPartnerSection', () => panelMock('partner'));
vi.mock('@/components/admin/MemberSubgroupSection', () => panelMock('subgroup'));
vi.mock('@/components/admin/AdminMemberCounselorChatClient', () => ({
  default: ({ initial }: { initial: { thread: { id: string } } }) => <form data-panel="chat" data-composer={initial.thread.id} />,
}));
vi.mock('@/components/admin/AdminMemberCounselorAssign', () => panelMock('counselor-assign'));
vi.mock('@/components/admin/AdminMemberPlacedOutcomeForm', () => panelMock('placed-outcome-form'));
vi.mock('@/components/admin/AdminMemberEnrollmentFundingForm', () => ({
  default: ({ enrollmentId }: { enrollmentId: string | null }) => (
    <div data-panel="enrollment-funding" data-enrollment-id={enrollmentId} />
  ),
}));
vi.mock('@/components/admin/AdminMemberWorkspaceEmail', () => panelMock('workspace-email'));
vi.mock('@/components/admin/AdminMemberWioaReviewPanel', () => ({
  default: ({ snapshot, applyScreening, expectedSubmittedAt, expectedEvidenceRevision }: {
    snapshot: unknown;
    applyScreening?: { id: string; q1: string | null } | null;
    expectedSubmittedAt?: string;
    expectedEvidenceRevision?: string;
  }) => (
    <div
      data-panel="wioa-review"
      data-has-snapshot={Boolean(snapshot)}
      data-screening-id={applyScreening?.id}
      data-first-answer={applyScreening?.q1 ?? 'unanswered'}
      data-submitted-at={expectedSubmittedAt}
      data-revision={expectedEvidenceRevision}
    />
  ),
}));
vi.mock('@/components/admin/ApplicantTriageChecklist', () => panelMock('triage'));
vi.mock('@/components/admin/MemberCourseraDiagnoseButton', () => panelMock('coursera-diagnose'));
vi.mock('@/components/admin/AdminMemberSkillCheckpointPanel', () => panelMock('skill-checkpoints'));
vi.mock('@/components/enrollment/EnrollmentAgreementCard', () => ({
  default: ({ memberId }: { memberId?: string }) => <div data-panel="enrollment-agreement" data-member-id={memberId} />,
}));
vi.mock('@/app/admin/members/[id]/AdminMemberNotesPanel', () => panelMock('notes'));

import AdminMemberDetailPage from '@/app/admin/members/[id]/page';
import {
  ADMIN_MEMBER_DETAIL_TABS,
  ADMIN_MEMBER_DETAIL_TABS_ID_BASE,
  parseAdminMemberDetailTab,
} from '@/app/admin/members/[id]/memberDetailTabs';
import { TabPanel, Tabs } from '@/components/portal/kit';

const INSTANT = new Date('2026-09-19T02:30:00Z');
const BASE = ADMIN_MEMBER_DETAIL_TABS_ID_BASE;
const TAB_IDS = ['overview', 'program', 'eligibility', 'placement', 'messages', 'notes', 'activity'] as const;

/** Every sub-panel the long page had, keyed by the tab that now owns it. */
const PANELS_BY_TAB: Record<(typeof TAB_IDS)[number], string[]> = {
  overview: ['db-actions', 'quick-summary', 'send-links', 'counselor-assign', 'partner', 'subgroup', 'workspace-email'],
  program: ['program-change', 'coursera-diagnose', 'skill-checkpoints', 'enrollment-funding', 'enrollment-agreement'],
  eligibility: ['consent', 'coursera-approval'],
  placement: ['placed-outcome-form', 'ai-matches', 'resumes'],
  messages: ['chat'],
  notes: ['notes'],
  activity: [],
};

async function renderPage(searchParams?: Record<string, string | string[] | undefined>): Promise<Document> {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams ?? {})) {
    for (const entry of Array.isArray(value) ? value : value === undefined ? [] : [value]) query.append(key, entry);
  }
  window.history.replaceState(null, '', `/admin/members/member-1${query.size ? `?${query}` : ''}`);
  const html = renderToStaticMarkup(
    withPortalIntl(await AdminMemberDetailPage({
      params: Promise.resolve({ id: 'member-1' }),
      ...(searchParams ? { searchParams: Promise.resolve(searchParams) } : {}),
    })),
  );
  const doc = document.implementation.createHTMLDocument('member detail');
  doc.body.innerHTML = html;
  return doc;
}

function panel(doc: Document, id: string): HTMLElement {
  const el = doc.getElementById(`${BASE}-panel-${id}`);
  if (!el) throw new Error(`missing panel ${id}`);
  return el;
}

function tab(doc: Document, id: string): HTMLElement {
  const el = doc.getElementById(`${BASE}-tab-${id}`);
  if (!el) throw new Error(`missing tab ${id}`);
  return el;
}

describe('AdminMemberDetailPage record tabs (server render)', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/admin/members/member-1');
    vi.stubEnv('ENROLLMENT_AGREEMENTS_ENABLED', 'true');
    for (const key of Object.keys(db.overrides)) delete db.overrides[key];
    db.overrides['user.findFirst'] = async () => ({
      id: 'member-1',
      organizationId: 'org-1',
      email: 'fixture@example.com',
      fullName: 'Fixture Member',
      phone: '5125550100',
      deletedAt: null,
      enrolledProgram: null,
      enrolledAt: null,
      courseEnrollments: [],
      programChangedAt: null,
      assessmentCompleted: false,
      assessmentAttemptCount: 0,
      assessmentRetakeRequestedAt: null,
      assessmentHistory: [],
      assessmentCompletedAt: null,
      assessmentScore: null,
      assessmentScorePct: null,
      programInterest: null,
      assessmentAnswers: null,
      interviewEligible: false,
      interviewRequestedAt: null,
      interviewCompletedAt: null,
      workspaceEmail: null,
      workspaceEmailProvisioned: false,
      careerRecommendationJson: null,
      applications: [{ id: 'application-1', status: 'PENDING', programInterest: 'it-support', submittedAt: INSTANT, recommendedCareerTitle: 'Data Analyst', programRankedSlugs: [] }],
      applyEligibilityScreenings: [],
      memberEvents: [],
      wioaQualificationJson: null,
      wioaReviewStatus: null,
      wioaReviewedAt: null,
      wioaReviewedByUserId: null,
      wioaReviewNotes: null,
      courseraEnrollmentApproved: false,
      courseraEnrollmentApprovedAt: null,
      courseraEnrollmentApprovedById: null,
      profile: null,
      learningProgress: [],
      courseProgress: [],
      memberProgramProgress: [],
      userCertifications: [],
      aiJobMatches: [],
    });
    db.overrides['auditLog.findMany'] = async () => [
      { id: 'a1', action: 'admin_program_change', createdAt: INSTANT, actorEmailSnapshot: null, actorRoleSnapshot: null, actor: { fullName: 'Staff Person' } },
    ];
    db.overrides['memberEvent.findMany'] = async (args: unknown) => {
      const where = (args as { where?: { userId?: string; eventName?: unknown } }).where ?? {};
      // The page's other memberEvent read (pending placement) filters by eventName.
      if (where.eventName) return [];
      return [{ id: 'e1', eventName: 'career_plan_saved', createdAt: new Date('2026-09-18T10:00:00Z') }];
    };
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    routerRefresh.mockClear();
  });

  it('mounts one agreement card for the selected student in Program without changing billing panels', async () => {
    const doc = await renderPage({ tab: 'program' });
    const agreements = doc.querySelectorAll('[data-panel="enrollment-agreement"]');
    expect(agreements).toHaveLength(1);
    expect(agreements[0].getAttribute('data-member-id')).toBe('member-1');
    expect(agreements[0].closest('[role="tabpanel"]')?.id).toBe(`${BASE}-panel-program`);
    expect(panel(doc, 'program').querySelector('[data-panel="enrollment-funding"]')).not.toBeNull();
  });

  it('does not mount agreement collection while its migration gate is closed', async () => {
    vi.stubEnv('ENROLLMENT_AGREEMENTS_ENABLED', 'false');
    const doc = await renderPage({ tab: 'program' });
    expect(doc.querySelector('[data-panel="enrollment-agreement"]')).toBeNull();
    expect(panel(doc, 'program').querySelector('[data-panel="enrollment-funding"]')).not.toBeNull();
  });

  it('renders the seven tabs wired to seven server-rendered panels, Overview open by default', async () => {
    const doc = await renderPage();

    const tablist = doc.querySelector('[role="tablist"]');
    expect(tablist).not.toBeNull();
    expect(tablist!.getAttribute('aria-label')).toBe('Member record');
    const tabs = Array.from(tablist!.querySelectorAll('[role="tab"]'));
    expect(tabs.map((el) => el.textContent)).toEqual(['Overview', 'Program', 'Eligibility', 'Placement', 'Messages', 'Notes', 'Activity']);
    expect(ADMIN_MEMBER_DETAIL_TABS.map((t) => t.id)).toEqual([...TAB_IDS]);

    for (const id of TAB_IDS) {
      const t = tab(doc, id);
      const p = panel(doc, id);
      expect(t.getAttribute('aria-controls')).toBe(p.id);
      expect(p.getAttribute('role')).toBe('tabpanel');
      expect(p.getAttribute('aria-labelledby')).toBe(t.id);
      // Every panel is in the HTML — no client fetch, no layout shift.
      expect(p.hasAttribute('hidden')).toBe(id !== 'overview');
      expect(t.getAttribute('aria-selected')).toBe(id === 'overview' ? 'true' : 'false');
      expect(t.getAttribute('tabindex')).toBe(id === 'overview' ? '0' : '-1');
    }
  });

  it('opens the tab named by ?tab= and falls back to Overview for unknown values', async () => {
    const program = await renderPage({ tab: 'program' });
    expect(panel(program, 'program').hasAttribute('hidden')).toBe(false);
    expect(panel(program, 'overview').hasAttribute('hidden')).toBe(true);
    expect(tab(program, 'program').getAttribute('aria-selected')).toBe('true');

    const activity = await renderPage({ tab: 'ACTIVITY' });
    expect(panel(activity, 'activity').hasAttribute('hidden')).toBe(false);

    const bogus = await renderPage({ tab: 'nope' });
    expect(panel(bogus, 'overview').hasAttribute('hidden')).toBe(false);
    expect(panel(bogus, 'program').hasAttribute('hidden')).toBe(true);

    expect(parseAdminMemberDetailTab(['eligibility', 'overview'])).toBe('eligibility');
    expect(parseAdminMemberDetailTab(undefined)).toBe('overview');
    expect(parseAdminMemberDetailTab(' Messages ')).toBe('messages');
  });

  it('keeps exactly one h1 (the page header) and every section h2 inside a panel', async () => {
    const doc = await renderPage();
    const h1s = doc.querySelectorAll('h1');
    expect(h1s).toHaveLength(1);
    expect(h1s[0].textContent).toBe('Fixture Member');

    const h2s = Array.from(doc.querySelectorAll('h2'));
    expect(h2s.length).toBeGreaterThanOrEqual(14);
    for (const h2 of h2s) {
      expect(h2.closest('[role="tabpanel"]'), `h2 "${h2.textContent}" sits outside every panel`).not.toBeNull();
    }
  });

  it('keeps the report and welcome actions in Overview and the report in Eligibility', async () => {
    const doc = await renderPage();
    const actions = doc.querySelector('[aria-labelledby="admin-member-actions-title"]')!;
    expect(actions.textContent).toContain('Download application report');
    expect(actions.textContent).toContain('Resend welcome letter');
    expect(panel(doc, 'eligibility').textContent).toContain('Download application report');
  });

  it('explains when no application exists without showing a report control', async () => {
    const baseUser = db.overrides['user.findFirst'];
    db.overrides['user.findFirst'] = async () => ({ ...(await baseUser({}) as object), applications: [] });
    const doc = await renderPage();
    const actions = doc.querySelector('[aria-labelledby="admin-member-actions-title"]')!;
    expect(actions.textContent).toContain('No application is on file to download.');
    expect(actions.textContent).not.toContain('Download application report');
    expect(actions.textContent).toContain('Resend welcome letter');
  });

  it('groups the record sections under the expected tabs', async () => {
    const doc = await renderPage();
    const headingsIn = (id: string) => Array.from(panel(doc, id).querySelectorAll('h2')).map((h) => h.textContent);
    expect(headingsIn('overview')).toEqual(['Admin Actions', 'Profile', 'Counselor assignment', 'Career-plan signal', 'Workspace email']);
    expect(headingsIn('program')).toEqual(['Program', 'Coursera training', 'Benefit & Support Requests', 'Enrollment funding & workspace']);
    expect(headingsIn('eligibility')).toEqual(['Application status', 'Application review']);
    expect(headingsIn('placement')).toEqual(['Outcomes summary', 'Placement record', 'Resumes']);
    expect(headingsIn('messages')).toEqual(['Counselor conversation']);
    expect(headingsIn('notes')).toEqual(['Notes']);
    expect(headingsIn('activity')).toEqual(['Recent activity']);
  });

  it('shows recorded benefit requests in Program without turning them into provider enrollment actions', async () => {
    db.overrides['benefitRequest.findMany'] = async () => [{ id: 'benefit-1', benefit: 'coursera', status: 'PENDING',
      createdAt: new Date('2026-10-01T12:00:00Z'), updatedAt: new Date('2026-10-01T12:00:00Z') }];
    const doc = await renderPage();
    const section = doc.querySelector('[aria-labelledby="admin-member-service-requests-title"]');
    expect(section?.closest('[role="tabpanel"]')?.getAttribute('id')).toBe(panel(doc, 'program').id);
    expect(section?.textContent).toContain('Benefit request');
    expect(section?.textContent).toContain('pending');
    expect(section?.textContent).toContain('does not confirm a live provider seat');
    expect(section?.querySelector('button')).toBeNull();
  });

  it('preserves every existing sub-panel exactly once, under its tab', async () => {
    const doc = await renderPage();
    for (const id of TAB_IDS) {
      for (const name of PANELS_BY_TAB[id]) {
        const nodes = doc.querySelectorAll(`[data-panel="${name}"]`);
        expect(nodes, `panel ${name}`).toHaveLength(1);
        expect(nodes[0].closest('[role="tabpanel"]')?.id, `panel ${name} tab`).toBe(`${BASE}-panel-${id}`);
      }
    }
    // The journey strip stays above the tabs, not inside one.
    const strip = doc.querySelector('[data-panel="progress-strip"]');
    expect(strip).not.toBeNull();
    expect(strip!.closest('[role="tabpanel"]')).toBeNull();
    // Conditional panels stay conditional (no WIOA snapshot / triage / assessment on this fixture).
    for (const name of ['wioa-review', 'triage', 'assessment']) {
      expect(doc.querySelector(`[data-panel="${name}"]`), name).toBeNull();
    }
  });

  it('adds application decisions below the existing metadata in Eligibility without duplicating WIOA controls', async () => {
    const doc = await renderPage({ tab: 'eligibility' });
    const eligibility = panel(doc, 'eligibility');
    const review = eligibility.querySelector('[data-testid="counselor-intake-review-panel"]');
    expect(review).not.toBeNull();
    expect(doc.querySelectorAll('[data-testid="counselor-intake-review-panel"]')).toHaveLength(1);
    expect(review!.previousElementSibling?.textContent).toContain('Recommended career: Data Analyst');
    expect(review!.querySelector('#intake-decision-notes-application-1')).not.toBeNull();
    expect(Array.from(review!.querySelectorAll('button')).map((button) => button.textContent)).toEqual(['Approve', 'Deny', 'Request info']);
    expect(review!.textContent).not.toContain('WIOA intake verification');
  });

  it('offers the existing final-retake request beside Eligibility answers and links there from Overview', async () => {
    const baseUser = db.overrides['user.findFirst'];
    db.overrides['user.findFirst'] = async (args) => ({
      ...(await baseUser(args) as object), assessmentCompleted: true, assessmentAttemptCount: 1,
      assessmentCompletedAt: INSTANT, assessmentScorePct: 27,
    });
    const request = vi.fn(async () => Response.json({ ok: true, message: 'Final retake requested.' }));
    vi.stubGlobal('fetch', request);
    vi.stubGlobal('scrollTo', vi.fn());
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    render(withPortalIntl(await AdminMemberDetailPage({ params: Promise.resolve({ id: 'member-1' }), searchParams: Promise.resolve({ tab: 'eligibility' }) })));
    const section = screen.getByRole('region', { name: 'Preassessment retake' });
    expect(section.closest('[role="tabpanel"]')?.id).toBe(`${BASE}-panel-eligibility`);
    expect(section.previousElementSibling).toHaveAttribute('data-panel', 'assessment');
    expect(screen.getByRole('link', { name: 'Review answers & retake permission', hidden: true })).toHaveAttribute('href', '#admin-member-preassessment');
    fireEvent.click(within(section).getByRole('button', { name: 'Request final retake' }));
    expect(request).not.toHaveBeenCalled();
    const dialog = within(section).getByRole('dialog', { name: 'Request final retake for Fixture Member?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Request final retake' }));
    await waitFor(() => expect(routerRefresh).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/admin/members/member-1/reset-assessment', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ memberId: 'member-1' }),
    });
    expect(within(section).getByTestId('allow-assessment-retake')).toBeDisabled();
  });

  it('opens the Eligibility retake controls from the Overview assessment link', async () => {
    window.history.replaceState({}, '', '/admin/members/member-1?tab=overview');
    const baseUser = db.overrides['user.findFirst'];
    db.overrides['user.findFirst'] = async (args) => ({
      ...(await baseUser(args) as object), assessmentCompleted: true, assessmentAttemptCount: 1,
    });
    render(withPortalIntl(await AdminMemberDetailPage({ params: Promise.resolve({ id: 'member-1' }), searchParams: Promise.resolve({ tab: 'overview' }) })));
    fireEvent.click(screen.getByRole('link', { name: 'Review answers & retake permission' }));
    await waitFor(() => expect(screen.getByRole('region', { name: 'Preassessment retake' })).toBeVisible());
    expect(screen.getByRole('tab', { name: 'Eligibility' })).toHaveAttribute('aria-selected', 'true');
    window.history.replaceState({}, '', '/');
  });

  it.each([
    { count: 1, pending: INSTANT, label: 'Retake requested' },
    { count: 2, pending: null, label: 'Attempt limit reached' },
    { count: 2, pending: INSTANT, label: 'Attempt limit reached' },
  ])('keeps the Eligibility action disabled in state %j', async ({ count, pending, label }) => {
    const baseUser = db.overrides['user.findFirst'];
    db.overrides['user.findFirst'] = async (args) => ({
      ...(await baseUser(args) as object), assessmentCompleted: true,
      assessmentAttemptCount: count, assessmentRetakeRequestedAt: pending,
    });
    const doc = await renderPage({ tab: 'eligibility' });
    const section = panel(doc, 'eligibility').querySelector('[aria-labelledby="admin-member-preassessment-retake-title"]');
    const button = section?.querySelector('[data-testid="allow-assessment-retake"]');
    expect(button?.textContent).toBe(label);
    expect(button?.hasAttribute('disabled')).toBe(true);
  });

  it.each([
    ['Approve', 'APPROVED', 'Application approved.'],
    ['Deny', 'DENIED', 'Application denied.'],
    ['Request info', 'NEEDS_INFO', 'Application marked as needing more information.'],
  ])('submits %s from the member record with its application ID after confirmation', async (label, status, outcome) => {
    const request = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    vi.stubGlobal('fetch', request);
    render(withPortalIntl(await AdminMemberDetailPage({
      params: Promise.resolve({ id: 'member-1' }),
      searchParams: Promise.resolve({ tab: 'eligibility' }),
    })));
    const review = within(screen.getByTestId('counselor-intake-review-panel'));
    fireEvent.change(review.getByRole('textbox', { name: /Decision notes/ }), { target: { value: 'Reviewed intake documents' } });
    fireEvent.click(review.getByRole('button', { name: label }));
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(review.getByRole('button', { name: `Confirm: ${label}` }));
    await waitFor(() => expect(review.getByRole('status').textContent).toBe(outcome));
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/admin/members/application-1/status', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status, notes: 'Reviewed intake documents' }),
    });
    expect(routerRefresh).toHaveBeenCalledTimes(1);
  });

  it('keeps application IDs and program interests in the full and schema fallback reads', async () => {
    const baseUser = db.overrides['user.findFirst'];
    const selects: Array<{ applications: { select: Record<string, boolean> }; wioaQualificationJson?: boolean }> = [];
    db.overrides['user.findFirst'] = async (args) => {
      const { select } = args as { select: (typeof selects)[number] };
      selects.push(select);
      if (select.wioaQualificationJson) throw new Error('wioa_qualification_json unavailable');
      return baseUser(args);
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const doc = await renderPage({ tab: 'eligibility' });
    expect(selects).toHaveLength(2);
    for (const select of selects) {
      expect(select.applications.select).toMatchObject({ id: true, programInterest: true });
    }
    expect(panel(doc, 'eligibility').querySelector('#intake-decision-notes-application-1')).not.toBeNull();
  });

  it('shows partial apply screening evidence for admin review when no self-screening snapshot exists', async () => {
    const baseUser = db.overrides['user.findFirst'];
    db.overrides['user.findFirst'] = async (args) => ({
      ...(await baseUser(args) as object),
      applyEligibilityScreenings: [{
        id: 'screening-1', organizationId: 'org-1', createdAt: INSTANT,
        q1: null, q2: null, q3: null, qualifies: false, yesCount: 0,
        receivingUnemployment: 'yes', exhaustedUnemployment: null, layoffCompany: null,
        snapWic: null, publicAssistancePrograms: [], publicAssistanceHelpRequested: null,
      }],
    });
    const doc = await renderPage({ tab: 'eligibility' });
    const review = panel(doc, 'eligibility').querySelector('[data-panel="wioa-review"]');
    expect(review).not.toBeNull();
    expect(review!.getAttribute('data-has-snapshot')).toBe('false');
    expect(review!.getAttribute('data-screening-id')).toBe('screening-1');
    expect(review!.getAttribute('data-first-answer')).toBe('unanswered');
    expect(review!.getAttribute('data-submitted-at')).toBe(INSTANT.toISOString());
    expect(review!.getAttribute('data-revision')).toMatch(/^[a-f0-9]{64}$/);
  });

  it('does not review apply screening evidence from a different organization', async () => {
    const baseUser = db.overrides['user.findFirst'];
    db.overrides['user.findFirst'] = async (args) => ({
      ...(await baseUser(args) as object),
      applyEligibilityScreenings: [{ id: 'foreign-screening', organizationId: 'org-other', createdAt: INSTANT }],
    });
    const doc = await renderPage({ tab: 'eligibility' });
    expect(panel(doc, 'eligibility').querySelector('[data-panel="wioa-review"]')).toBeNull();
  });

  it('keeps both progress feeds, each labelled with its source, inside Program', async () => {
    const doc = await renderPage();
    const sources = Array.from(panel(doc, 'program').querySelectorAll('[data-progress-source]'));
    expect(sources.map((el) => el.getAttribute('data-progress-source'))).toEqual(['course-progress', 'coursera-learner-detail']);
    expect(sources[0].textContent).toMatch(/^Source: WorkforceAP course-progress rows/);
    expect(sources[1].textContent).toMatch(/^Source: Coursera B4B enrollment report/);
    expect(sources[0].closest('section')?.querySelector('h2')?.textContent).toBe('Program');
    expect(sources[1].closest('section')?.querySelector('h2')?.textContent).toBe('Coursera training');
  });

  it('keeps the program-change control pointed at the same member and options, inside Program', async () => {
    const doc = await renderPage();
    const form = doc.querySelector('[data-panel="program-change"]') as HTMLElement;
    expect(form.getAttribute('data-user-id')).toBe('member-1');
    expect(form.getAttribute('data-options')).toBe('fallback');
    expect(form.getAttribute('data-current')).toBe('');
    expect(form.closest('[role="tabpanel"]')?.id).toBe(`${BASE}-panel-program`);
  });

  it('uses the alias-matched saved curriculum without granting primary-enrollment funding controls', async () => {
    const baseUser = db.overrides['user.findFirst'];
    let enrollmentSelect: unknown;
    db.overrides['user.findFirst'] = async (args) => {
      enrollmentSelect = (args as { select: { courseEnrollments: unknown } }).select.courseEnrollments;
      return {
        ...(await baseUser(args) as object),
        enrolledProgram: 'data-science-and-database-administrator-dba-professional-certificate-ibm',
        enrolledAt: new Date('2026-01-01T00:00:00Z'),
        courseEnrollments: [{
          programSlug: 'data-science-professional-certificate-ibm', curriculumVersion: '2026-approved-v2',
          isPrimary: false, enrolledAt: INSTANT,
        }],
        courseProgress: [{
          programSlug: 'data-science-and-database-administrator-dba-professional-certificate-ibm',
          courseSlug: 'introduction-to-data-engineering', courseId: 'zQV3KCOCEeui6AoQjSZBrQ',
          status: 'COMPLETED', percentComplete: 100, lastUpdatedAt: INSTANT,
        }],
      };
    };
    const doc = await renderPage({ tab: 'program' });
    const program = panel(doc, 'program');
    expect(enrollmentSelect).toEqual({
      orderBy: { enrolledAt: 'desc' },
      select: { programSlug: true, curriculumVersion: true, isPrimary: true, enrolledAt: true },
    });
    expect(program.textContent).toContain('11% overall · 1 of 9 complete');
    expect(program.textContent).toContain('Sep 19, 2026');
    expect(program.textContent).not.toContain('Jan 1, 2026');
    expect(program.querySelector('[data-panel="program-change"]')?.getAttribute('data-current')).toBe('data-science-professional-certificate-ibm');
    expect(program.querySelector('[data-panel="enrollment-funding"]')?.getAttribute('data-enrollment-id')).toBeNull();
    expect(program.textContent).toContain('No primary enrollment is on file');
    expect(panel(doc, 'activity').querySelector('[data-enrollment-drift]')).not.toBeNull();
  });

  it('leaves unrelated historical enrollments unresolved even when legacy pointers and progress exist', async () => {
    const baseUser = db.overrides['user.findFirst'];
    db.overrides['user.findFirst'] = async (args) => ({
      ...(await baseUser(args) as object),
      enrolledProgram: 'data-science-professional-certificate-ibm',
      enrolledAt: INSTANT,
      courseEnrollments: [{ programSlug: 'ux-design-professional-certificate-google', curriculumVersion: '2026-approved-v2', isPrimary: false, enrolledAt: INSTANT }],
      courseProgress: [{
        programSlug: 'data-science-professional-certificate-ibm', courseSlug: 'introduction-to-data-engineering',
        courseId: 'zQV3KCOCEeui6AoQjSZBrQ', status: 'COMPLETED', percentComplete: 100, lastUpdatedAt: INSTANT,
      }],
    });
    const doc = await renderPage({ tab: 'program' });
    const program = panel(doc, 'program');
    expect(program.querySelector('[data-panel="program-change"]')?.getAttribute('data-current')).toBe('');
    expect(program.textContent).toContain('Enrolled date: —');
    expect(program.textContent).toContain('Training activity with no enrollment on file');
    expect(program.textContent).not.toMatch(/\d+ of \d+ complete/);
    expect(program.querySelector('[data-panel="enrollment-funding"]')?.getAttribute('data-enrollment-id')).toBeNull();
  });

  it('keeps an actual primary assignment ahead of a different legacy pointer and secondary enrollment', async () => {
    const baseUser = db.overrides['user.findFirst'];
    const primary = {
      id: 'primary-ux',
      programSlug: 'ux-design-professional-certificate-google', curriculumVersion: '2026-approved-v2',
      isPrimary: true, enrolledAt: INSTANT, enrolledByAdminId: 'staff-1',
      fundingSource: null, fundingNotes: null, workspaceEmail: null, workspaceEmailProvisioned: false,
    };
    db.overrides['courseEnrollment.findFirst'] = async (args) => {
      expect(args).toMatchObject({ where: { isPrimary: true }, select: { id: true } });
      return primary;
    };
    db.overrides['user.findFirst'] = async (args) => ({
      ...(await baseUser(args) as object),
      enrolledProgram: 'data-science-professional-certificate-ibm',
      enrolledAt: new Date('2026-01-01T00:00:00Z'),
      courseEnrollments: [
        { programSlug: 'data-science-professional-certificate-ibm', curriculumVersion: 'legacy-v1', isPrimary: false, enrolledAt: INSTANT },
        primary,
      ],
    });
    const doc = await renderPage({ tab: 'program' });
    const program = panel(doc, 'program');
    expect(program.textContent).toContain('0% overall · 0 of 8 complete');
    expect(program.textContent).toContain('Sep 19, 2026');
    expect(program.textContent).not.toContain('Jan 1, 2026');
    expect(program.querySelector('[data-panel="program-change"]')?.getAttribute('data-current')).toBe(primary.programSlug);
    expect(program.querySelector('[data-panel="enrollment-funding"]')?.getAttribute('data-enrollment-id')).toBe(primary.id);
    expect(program.querySelector('[aria-labelledby="admin-member-funding-title"]')?.textContent).toContain('Primary program: User Experience');
    expect(panel(doc, 'activity').querySelector('[data-enrollment-drift]')).not.toBeNull();
  });

  it.each([
    [{ programSlug: 'ai-practitioner-professional-certificate-aws', name: 'AWS', status: 'inactive' }],
    [
      { programSlug: 'ai-professional-developer-certificate-ibm', name: 'Legacy AWS', status: 'active' },
      { programSlug: 'ai-practitioner-professional-certificate-aws', name: 'AWS', status: 'inactive' },
    ],
    [{ programSlug: 'unknown-tenant-track', name: 'Retired track', status: 'active' }],
  ].map((rows) => [rows]))('preserves an explicit catalog with no derived choices through the actual page', async (rows) => {
    db.overrides['organizationProgramCatalog.findMany'] = async () => rows;
    const doc = await renderPage({ tab: 'program' });
    const form = doc.querySelector('[data-panel="program-change"]') as HTMLElement;
    expect(form.getAttribute('data-options')).toBe('0');
    expect(form.getAttribute('data-current')).toBe('');
  });

  it('keeps the #placed-outcome anchor (with the placement form) inside the Placement panel', async () => {
    const doc = await renderPage();
    const anchors = doc.querySelectorAll('#placed-outcome');
    expect(anchors).toHaveLength(1);
    const anchor = anchors[0] as HTMLElement;
    expect(anchor.closest('[role="tabpanel"]')?.id).toBe(`${BASE}-panel-placement`);
    expect(anchor.querySelector('h2')?.textContent).toBe('Placement record');
    expect(anchor.querySelector('[data-panel="placed-outcome-form"]')).not.toBeNull();
  });

  it('puts the counselor thread composer in Messages and the merged trail in Activity', async () => {
    const doc = await renderPage();
    const composer = doc.querySelector('[data-composer="thread-1"]');
    expect(composer).not.toBeNull();
    expect(composer!.closest('[role="tabpanel"]')?.id).toBe(`${BASE}-panel-messages`);

    const activity = panel(doc, 'activity');
    const rows = Array.from(activity.querySelectorAll('li'));
    expect(rows.map((li) => li.querySelector('p')?.textContent)).toEqual(['Program change', 'Career plan saved']);
    expect(rows[0].textContent).toContain('Staff · Staff Person');
    expect(rows[1].textContent).toContain('Member');
    // The lifecycle route is a redirect alias of this tab, so the panel never links back to it.
    expect(activity.querySelector('a[href="/admin/members/member-1/lifecycle"]')).toBeNull();
    expect(activity.querySelector('a[href="/admin/audit-logs"]')).not.toBeNull();
  });

  it('flags enrollment drift on the Activity tab and names the enrollment origin', async () => {
    const baseUser = db.overrides['user.findFirst'];
    // Pointer set, no primary CourseEnrollment → drift, no origin label.
    db.overrides['user.findFirst'] = async () => ({ ...(await baseUser({}) as object), enrolledProgram: 'aws-cloud-technology-amazon' });
    const pointerOnly = panel(await renderPage({ tab: 'activity' }), 'activity');
    const notice = pointerOnly.querySelector('[data-enrollment-drift]');
    expect(notice).not.toBeNull();
    expect(notice!.className).toContain('wa-kit-tone--alert');
    expect(notice!.textContent).toContain('User.enrolledProgram = aws-cloud-technology-amazon');
    expect(notice!.textContent).toContain('CourseEnrollment.programSlug = missing');
    expect(notice!.querySelector('a[href="/admin/diagnostics"]')).not.toBeNull();
    expect(pointerOnly.querySelector('[data-enrollment-origin]')?.textContent).toContain('no CourseEnrollment on file');

    // Same program on both sides, self-enrolled → no drift notice, origin label shown.
    db.overrides['courseEnrollment.findFirst'] = async () => ({
      programSlug: 'aws-cloud-technology-amazon', curriculumVersion: 'legacy-v1', enrolledAt: INSTANT, enrolledByAdminId: null,
      fundingSource: null, fundingNotes: null, workspaceEmail: null, workspaceEmailProvisioned: false,
    });
    const aligned = panel(await renderPage({ tab: 'activity' }), 'activity');
    expect(aligned.querySelector('[data-enrollment-drift]')).toBeNull();
    expect(aligned.querySelector('[data-enrollment-origin]')?.textContent).toContain('Self-enrolled');

    // Enrollment row without the pointer, admin-enrolled → drift again.
    db.overrides['user.findFirst'] = baseUser;
    db.overrides['courseEnrollment.findFirst'] = async () => ({
      programSlug: 'aws-cloud-technology-amazon', curriculumVersion: 'legacy-v1', enrolledAt: INSTANT, enrolledByAdminId: 'staff-1',
      fundingSource: null, fundingNotes: null, workspaceEmail: null, workspaceEmailProvisioned: false,
    });
    const recordOnly = panel(await renderPage({ tab: 'activity' }), 'activity');
    expect(recordOnly.querySelector('[data-enrollment-drift]')?.textContent).toContain('User.enrolledProgram = null');
    expect(recordOnly.querySelector('[data-enrollment-origin]')?.textContent).toContain('Admin-enrolled');
  });

  it('renders member event entity and redacted metadata inside an "Event details" disclosure', async () => {
    db.overrides['memberEvent.findMany'] = async (args: unknown) => {
      const where = (args as { where?: { eventName?: unknown } }).where ?? {};
      if (where.eventName) return [];
      return [{
        id: 'e1', eventName: 'placement_recorded', createdAt: new Date('2026-09-18T10:00:00Z'),
        entityType: 'PlacementRecord', entityId: 'pl-1',
        metadata: { employerName: 'Acme Corp', contactEmail: 'hr@acme.example', contact: { phone: '5125550100' }, tokens: ['abc'] },
      }];
    };
    const activity = panel(await renderPage({ tab: 'activity' }), 'activity');
    const rows = Array.from(activity.querySelectorAll('li'));
    const staffRow = rows.find((li) => li.textContent?.includes('Staff · Staff Person'));
    const memberRow = rows.find((li) => li.textContent?.includes('Placement recorded'));
    expect(staffRow?.querySelector('details')).toBeNull();
    const details = memberRow!.querySelector('details[data-event-details]');
    expect(details).not.toBeNull();
    expect(details!.querySelector('summary')?.textContent).toBe('Event details');
    expect(details!.textContent).toContain('PlacementRecord: pl-1');
    const json = details!.querySelector('pre')!.textContent!;
    expect(json).toContain('"employerName": "Acme Corp"');
    expect(json).toContain('"contactEmail": "[redacted]"');
    expect(json).toContain('"phone": "[redacted]"');
    expect(json).toContain('"tokens": "[redacted]"');
    expect(json).not.toContain('hr@acme.example');
    expect(json).not.toContain('5125550100');
  });

  it('loads up to 100 member events and folds rows past the first 20 into a "Show all" disclosure', async () => {
    let eventTake: unknown;
    db.overrides['memberEvent.findMany'] = async (args: unknown) => {
      const { where, take } = args as { where?: { eventName?: unknown }; take?: unknown };
      if (where?.eventName) return [];
      eventTake = take;
      return Array.from({ length: 30 }, (_, i) => ({
        id: `e${i}`, eventName: 'lesson_completed', createdAt: new Date(Date.UTC(2026, 8, 1, 0, 30 - i)),
        entityType: null, entityId: null, metadata: null,
      }));
    };
    const activity = panel(await renderPage({ tab: 'activity' }), 'activity');
    expect(eventTake).toBe(100);
    const overflow = activity.querySelector('details[data-activity-overflow]');
    expect(overflow).not.toBeNull();
    expect(overflow!.querySelector('summary')?.textContent).toBe('Show all 31 events');
    expect(overflow!.querySelectorAll('li')).toHaveLength(11);
    expect(activity.querySelectorAll('li')).toHaveLength(31);
    expect(activity.querySelectorAll(':scope > div > section > ul > li')).toHaveLength(20);
    expect(activity.querySelector('.wa-kit-tag')?.textContent).toBe('Latest 20 of 31');
    // No detail on events without entity/metadata.
    expect(activity.querySelector('details[data-event-details]')).toBeNull();
  });

  it('shows the identity card status chips from loaded data', async () => {
    const doc = await renderPage();
    const chips = Array.from(panel(doc, 'overview').querySelectorAll('.wa-kit-tag')).map((el) => el.textContent);
    expect(chips).toEqual(
      expect.arrayContaining(['No program enrolled', 'WIOA · Not reviewed', 'Application · Awaiting decision', 'No counselor assigned', 'Super admin']),
    );
  });

  it('paints a denied application and a not-eligible intake as danger, with the staff vocabulary words', async () => {
    // Before: the tone checks compared REJECTED/WITHDRAWN (never DENIED) and
    // 'NOT_ELIGIBLE' (uppercase) against the lowercase column, so both painted muted / warn.
    const baseUser = db.overrides['user.findFirst'];
    db.overrides['user.findFirst'] = async () => ({
      ...(await baseUser({}) as object),
      applications: [{ id: 'application-1', status: 'DENIED', programInterest: 'it-support', submittedAt: INSTANT, recommendedCareerTitle: null, programRankedSlugs: [] }],
      wioaReviewStatus: 'not_eligible',
    });
    const doc = await renderPage();
    const chips = Array.from(panel(doc, 'overview').querySelectorAll<HTMLElement>('.wa-kit-tag'));
    const application = chips.find((el) => el.textContent === 'Application · Denied');
    const wioa = chips.find((el) => el.textContent === 'WIOA · Not eligible');
    expect(application?.className).toContain('wa-kit-tag--danger');
    expect(wioa?.className).toContain('wa-kit-tag--danger');
    expect(chips.map((el) => el.textContent)).not.toContain('Application · denied');
    const eligibility = panel(doc, 'eligibility');
    const eligibilityTag = eligibility.querySelector('#admin-member-application-status-title ~ .wa-kit-tag') as HTMLElement | null;
    expect(eligibilityTag?.textContent).toBe('Denied');
    expect(eligibilityTag?.className).toContain('wa-kit-tag--danger');
  });

  it('labels the waiting-on-applicant application with the staff word and the alert tone', async () => {
    const baseUser = db.overrides['user.findFirst'];
    db.overrides['user.findFirst'] = async () => ({
      ...(await baseUser({}) as object),
      applications: [{ id: 'application-1', status: 'NEEDS_INFO', programInterest: 'it-support', submittedAt: INSTANT, recommendedCareerTitle: null, programRankedSlugs: [] }],
      wioaReviewStatus: 'needs_info',
    });
    const doc = await renderPage();
    const chips = Array.from(panel(doc, 'overview').querySelectorAll<HTMLElement>('.wa-kit-tag'));
    expect(chips.find((el) => el.textContent === 'Application · Waiting on applicant')?.className).toContain('wa-kit-tag--alert');
    expect(chips.find((el) => el.textContent === 'WIOA · Needs more information')?.className).toContain('wa-kit-tag--alert');
  });
});

// ─── Client island ──────────────────────────────────────────────────────────

function Island({ defaultValue = 'overview' }: { defaultValue?: string }) {
  return (
    <Tabs items={ADMIN_MEMBER_DETAIL_TABS} defaultValue={defaultValue} label="Member record" idBase={BASE} urlParam="tab">
      <TabPanel value="overview"><h2>Overview body</h2></TabPanel>
      <TabPanel value="program"><h2>Program body</h2></TabPanel>
      <TabPanel value="eligibility"><h2>Eligibility body</h2></TabPanel>
      <TabPanel value="placement">
        <section id="placed-outcome" aria-label="Placement record"><form data-panel="placed-outcome-form" /></section>
      </TabPanel>
      <TabPanel value="messages"><h2>Messages body</h2></TabPanel>
      <TabPanel value="notes"><h2>Notes body</h2></TabPanel>
      <TabPanel value="activity"><h2>Activity body</h2></TabPanel>
    </Tabs>
  );
}

describe('Admin member detail Tabs island (client)', () => {
  const scrollIntoView = vi.fn();

  beforeEach(() => {
    window.history.replaceState(null, '', '/admin/members/member-1');
    scrollIntoView.mockReset();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { value: scrollIntoView, configurable: true, writable: true });
  });
  afterEach(cleanup);

  it('opens Placement and scrolls to the placement record when a #placed-outcome deep link lands', async () => {
    window.history.replaceState(null, '', '/admin/members/member-1#placed-outcome');
    render(<Island />);

    const placementTab = screen.getByRole('tab', { name: 'Placement' });
    await waitFor(() => expect(placementTab).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'false');
    expect(document.getElementById(`${BASE}-panel-placement`)).not.toHaveAttribute('hidden');
    expect(document.getElementById(`${BASE}-panel-overview`)).toHaveAttribute('hidden');
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
    expect(scrollIntoView.mock.instances[0]).toBe(document.getElementById('placed-outcome'));
    expect(window.location.hash).toBe('#placed-outcome');
  });

  it('switches on click and mirrors the choice to ?tab= with replaceState (no navigation)', () => {
    const replaceState = vi.spyOn(window.history, 'replaceState');
    const pushState = vi.spyOn(window.history, 'pushState');
    render(<Island />);

    fireEvent.click(screen.getByRole('tab', { name: 'Activity' }));

    expect(screen.getByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true');
    expect(document.getElementById(`${BASE}-panel-activity`)).not.toHaveAttribute('hidden');
    expect(document.getElementById(`${BASE}-panel-overview`)).toHaveAttribute('hidden');
    expect(new URL(window.location.href).searchParams.get('tab')).toBe('activity');
    expect(window.location.pathname).toBe('/admin/members/member-1');
    expect(replaceState).toHaveBeenCalled();
    expect(pushState).not.toHaveBeenCalled();
    replaceState.mockRestore();
    pushState.mockRestore();
  });

  it('starts on the ?tab= value the server parsed', () => {
    render(<Island defaultValue={parseAdminMemberDetailTab('eligibility')} />);
    expect(screen.getByRole('tab', { name: 'Eligibility' })).toHaveAttribute('aria-selected', 'true');
    expect(document.getElementById(`${BASE}-panel-eligibility`)).not.toHaveAttribute('hidden');
    expect(document.getElementById(`${BASE}-panel-overview`)).toHaveAttribute('hidden');
  });
});
