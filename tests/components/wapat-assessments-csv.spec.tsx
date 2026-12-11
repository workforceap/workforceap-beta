/**
 * Admin Assessments CSV: WAPAT columns come from stored answers scored on the
 * server (wapatFromAnswers). Reconciles #2921's export onto #2914's scorer:
 * unanswered ranges are blank (never 0), the legacy points score never fills a
 * WAPAT column, and a genuinely all-wrong attempt still exports 0.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import AssessmentsTable from '@/components/admin/AssessmentsTable';
import { ASSESSMENT_QUESTIONS, scoreAssessment, type QuestionChoice } from '@/lib/assessment/answer-key';
import { wapatFromAnswers } from '@/lib/assessment/reviewRows';
import type { WapatResult } from '@/lib/assessment/wapat';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/admin/assessments',
  useSearchParams: () => new URLSearchParams(),
}));

const HEADER =
  'Name,Email,Phone,Program Interest,WAPAT Total %,Vocabulary %,Reading %,Math %,Points Score % (legacy),Date Completed';
const DATE = '2026-11-20T15:00:00.000Z';

const WRONG: Record<QuestionChoice, QuestionChoice> = { A: 'B', B: 'C', C: 'D', D: 'A' };
const key = () => Object.fromEntries(ASSESSMENT_QUESTIONS.map((q) => [q.id, q.correct])) as Record<number, QuestionChoice>;
const wrong = () => Object.fromEntries(ASSESSMENT_QUESTIONS.map((q) => [q.id, WRONG[q.correct]])) as Record<number, QuestionChoice>;

let blobs: Blob[] = [];
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;

beforeEach(() => {
  blobs = [];
  URL.createObjectURL = vi.fn((b: Blob | MediaSource) => {
    blobs.push(b as Blob);
    return 'blob:test';
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
  vi.restoreAllMocks();
});

type Row = { id: string; name: string; answers: unknown; pct: number | null };

/** Mirrors app/admin/assessments/page.tsx: WAPAT is computed server-side and passed down. */
async function exportRows(rows: Row[], { passWapat = true } = {}): Promise<string[]> {
  const wapatByUserId: Record<string, WapatResult> = {};
  for (const r of rows) wapatByUserId[r.id] = wapatFromAnswers(r.answers);
  render(
    <AssessmentsTable
      users={rows.map((r) => ({
        id: r.id,
        fullName: r.name,
        email: `${r.id}@example.test`,
        phone: null,
        programInterest: null,
        assessmentScore: null,
        assessmentScorePct: r.pct,
        assessmentCompletedAt: new Date(DATE),
        assessmentAnswers: r.answers,
        assessmentAttemptCount: 1,
        assessmentRetakeRequestedAt: null,
      }))}
      correctnessByUserId={{}}
      wapatByUserId={passWapat ? wapatByUserId : undefined}
      totalCount={rows.length}
      currentPage={1}
      pageSize={50}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
  expect(blobs).toHaveLength(1);
  const lines = (await blobs[0].text()).split('\n');
  expect(lines[0]).toBe(HEADER);
  return lines.slice(1);
}

/** Columns 4-8: WAPAT Total, Vocabulary, Reading, Math, Points (legacy). */
const scoreCells = (line: string) => line.split(',').slice(4, 9);

describe('admin assessments CSV: WAPAT columns', () => {
  it('complete attempt (Q1-26 right) exports WAPAT 74.3 / 100 / 100 / 18.2 beside legacy 69', async () => {
    const answers = wrong();
    const k = key();
    for (let id = 1; id <= 26; id++) answers[id] = k[id];
    const legacy = scoreAssessment(answers).pct;
    expect(legacy).toBe(69);
    const [row] = await exportRows([{ id: 'full', name: 'Full Answers', answers, pct: legacy }]);
    expect(row).toBe(`Full Answers,full@example.test,,,74.3,100,100,18.2,69,${DATE}`);
  });

  it('all 35 answered and all wrong exports a genuine 0 in every WAPAT column', async () => {
    const [row] = await exportRows([{ id: 'zero', name: 'All Wrong', answers: wrong(), pct: 0 }]);
    expect(scoreCells(row)).toEqual(['0', '0', '0', '0', '0']);
  });

  it('partial attempt (Q1-20 only) exports Vocabulary and leaves Reading, Math and Total blank, not 0', async () => {
    const k = key();
    const answers: Record<number, QuestionChoice> = {};
    for (let id = 1; id <= 20; id++) answers[id] = k[id];
    const [row] = await exportRows([{ id: 'part', name: 'Partial', answers, pct: 47 }]);
    expect(scoreCells(row)).toEqual(['', '100', '', '', '47']);
  });

  it('older record with no stored answers leaves every WAPAT column blank and keeps legacy 80 in its own column', async () => {
    const [row] = await exportRows([{ id: 'old', name: 'Legacy Only', answers: null, pct: 80 }]);
    expect(row).toBe(`Legacy Only,old@example.test,,,,,,,80,${DATE}`);
  });

  it('without server WAPAT data the WAPAT columns stay blank instead of borrowing the legacy score', async () => {
    const [row] = await exportRows([{ id: 'nodata', name: 'No Prop', answers: key(), pct: 100 }], { passWapat: false });
    expect(scoreCells(row)).toEqual(['', '', '', '', '100']);
  });

  it('mixed rows keep each row on its own scale', async () => {
    const rows = await exportRows([
      { id: 'a', name: 'A', answers: key(), pct: 100 },
      { id: 'b', name: 'B', answers: null, pct: 55 },
    ]);
    expect(rows.map(scoreCells)).toEqual([
      ['100', '100', '100', '100', '100'],
      ['', '', '', '', '55'],
    ]);
  });
});
