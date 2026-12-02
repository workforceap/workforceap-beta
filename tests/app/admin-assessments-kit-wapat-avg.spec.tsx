import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ASSESSMENT_QUESTIONS, type QuestionChoice } from '@/lib/assessment/answer-key';

/**
 * /admin/assessments (kit default): the row is named "WAPAT (Skills & Readiness)",
 * so its Avg Score must be the WAPAT Total mean scored from stored answers, never
 * the legacy weighted assessmentScorePct (Rigel round-1 finding on #2975: the row
 * showed 65% = mean of legacy 80/47/69 while the only complete WAPAT total was 74.3).
 */

type Member = {
  assessmentCompleted: boolean;
  assessmentCompletedAt: Date | null;
  assessmentScorePct: number | null;
  assessmentAnswers: unknown;
};
type Row = { assessment: string; completions: number; avgScore: string };

const h = vi.hoisted(() => ({
  members: [] as Array<{
    assessmentCompleted: boolean;
    assessmentCompletedAt: Date | null;
    assessmentScorePct: number | null;
    assessmentAnswers: unknown;
  }>,
  findManyFails: false,
  kitProps: null as unknown,
  aggregate: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
}));
vi.mock('@/app/seo', () => ({ buildPageMetadataAsync: vi.fn(async (input: unknown) => input) }));
vi.mock('@/lib/auth/server', () => ({ getUser: vi.fn(async () => ({ id: 'admin-1' })) }));

const completed = (m: Member) => m.assessmentCompleted && m.assessmentCompletedAt !== null;
const db = {
  user: {
    count: vi.fn(async () => h.members.filter(completed).length),
    findMany: vi.fn(async (args: { where: Record<string, unknown>; select: Record<string, boolean> }) => {
      if (h.findManyFails) throw new Error('db down');
      expect(args.select).toEqual({ assessmentAnswers: true });
      return h.members
        .filter((m) => completed(m) && m.assessmentAnswers !== null)
        .map((m) => ({ assessmentAnswers: m.assessmentAnswers }));
    }),
    aggregate: h.aggregate,
  },
};
vi.mock('@/lib/tenant/adminPageScope', () => ({
  resolveAdminPageTenant: vi.fn(async () => ({ ok: true, orgId: 'org-1', superAdmin: false })),
  withAdminPageScope: vi.fn(async (_scope: unknown, fn: (d: typeof db) => unknown) => fn(db)),
  inheritUserOrg: vi.fn(),
  inheritMemberOrg: vi.fn(),
  inheritLeaderOrg: vi.fn(),
  inheritInvitedByOrg: vi.fn(),
}));
vi.mock('@/lib/db/prisma', () => ({ prisma: {} }));
vi.mock('@/components/portal/kit/pages/admin-subviews/AssessmentsKit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/portal/kit/pages/admin-subviews/AssessmentsKit')>();
  return {
    ...actual,
    AssessmentsKit: (props: Parameters<typeof actual.AssessmentsKit>[0]) => {
      h.kitProps = props;
      return actual.AssessmentsKit(props);
    },
  };
});

import AdminAssessmentsPage from '@/app/admin/assessments/page';

const WRONG: Record<QuestionChoice, QuestionChoice> = { A: 'B', B: 'C', C: 'D', D: 'A' };
const DONE = new Date('2026-11-20T15:00:00.000Z');
/** Q1..rightThrough correct, the rest wrong, answering through answeredThrough. */
function answers(rightThrough: number, answeredThrough = 35) {
  const out: Record<number, QuestionChoice> = {};
  for (const q of ASSESSMENT_QUESTIONS) {
    if (q.id > answeredThrough) continue;
    out[q.id] = q.id <= rightThrough ? q.correct : WRONG[q.correct];
  }
  return out;
}
const member = (assessmentScorePct: number | null, assessmentAnswers: unknown): Member => ({
  assessmentCompleted: true,
  assessmentCompletedAt: DONE,
  assessmentScorePct,
  assessmentAnswers,
});

async function renderKitRow() {
  h.kitProps = null;
  const html = renderToStaticMarkup(await AdminAssessmentsPage({ searchParams: Promise.resolve({}) }));
  const props = h.kitProps as { assessments: Row[] } | null;
  if (!props) throw new Error('AssessmentsKit was not rendered');
  return { html, row: props.assessments[0] };
}

describe('/admin/assessments kit: WAPAT row Avg Score', () => {
  beforeEach(() => {
    h.members = [];
    h.findManyFails = false;
    // The pre-fix page read _avg.assessmentScorePct; answer it truthfully so a
    // regression shows the legacy mean (65%) rather than crashing.
    h.aggregate.mockReset().mockImplementation(async () => {
      const pcts = h.members.filter((m) => completed(m) && m.assessmentScorePct !== null).map((m) => m.assessmentScorePct as number);
      return { _avg: { assessmentScorePct: pcts.length ? pcts.reduce((a, b) => a + b, 0) / pcts.length : null } };
    });
  });

  it('averages WAPAT totals from complete answers only, not the legacy points mean', async () => {
    h.members = [
      member(80, null), // older record, no stored answers
      member(47, answers(20, 20)), // partial: Q1-20 only
      member(69, answers(26)), // complete: 26/35 = 74.3
    ];
    const { html, row } = await renderKitRow();
    expect(row).toMatchObject({ assessment: 'WAPAT (Skills & Readiness)', completions: 3, avgScore: '74.3%' });
    expect(html).toContain('74.3%');
    expect(html).not.toContain('65%');
    expect(h.aggregate).not.toHaveBeenCalled();
  });

  it('shows — when no member has a complete WAPAT, even with legacy scores stored', async () => {
    h.members = [member(80, null), member(47, answers(20, 20))];
    const { row } = await renderKitRow();
    expect(row).toMatchObject({ completions: 2, avgScore: '—' });
  });

  it('counts a genuine all-wrong attempt as 0, not as missing', async () => {
    h.members = [member(20, answers(0)), member(100, answers(35))]; // legacy mean 60
    const { row } = await renderKitRow();
    expect(row.avgScore).toBe('50%');
  });

  it('degrades to — with an error marker when the answers load fails', async () => {
    h.members = [member(69, answers(26))];
    h.findManyFails = true;
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { html, row } = await renderKitRow();
    expect(row).toMatchObject({ completions: 1, avgScore: '—' });
    expect(html).toContain('data-portal-error-state="admin-assessments-average-load"');
    err.mockRestore();
  });
});
