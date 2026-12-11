import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import TwoStageBillingCase, { type EnrolledProgram } from '@/app/admin/members/[id]/billing/TwoStageBillingCase';
import {
  BILLING_BOARD_COUNSELOR_STORAGE_KEY,
  billingDirectoryStorageKey,
  DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY,
} from '@/lib/billing/twoStage/boardCounselorDirectory';
import type { ContactSource, DraftFieldError, DraftReviewDto, DraftSaveDto } from '@/lib/billing/twoStage/dto';
import {
  CASE_ID,
  HASH_A,
  MEMBER_ID,
  emptyCaseSummary,
  j5Draft,
  j5DraftSummary,
  jsonResponse,
  openGates,
  waitingOnMichaelSummary,
} from '../fixtures/billing/twoStageSummary';

const BASE = `/api/admin/members/${MEMBER_ID}/billing/two-stage`;
const CASE = `${BASE}/cases/${CASE_ID}`;
const caseItem = {
  id: CASE_ID,
  programSlug: 'google-it-support-professional-certificate',
  className: 'Google IT Support Professional Certificate',
  createdAt: '2026-09-28T14:00:00.000Z',
  progress: emptyCaseSummary().progress,
};
const programs: EnrolledProgram[] = [
  {
    slug: 'google-it-support-professional-certificate',
    title: 'Google IT Support Professional Certificate',
    billingTerms: { available: true, reason: null },
  },
];

type Call = { method: string; url: string; body: unknown };

const field = (value: string | null, source: ContactSource, error: DraftFieldError | null = null) => ({
  value,
  source,
  error,
});

function buildReviewDto(
  stage: 'j5' | 'j6',
  patch: {
    boardName?: string;
    counselor?: { name?: string; email?: string; phone?: string };
    finance?: { name?: string; email?: string };
  },
  defaults: { counselorName?: string | null; counselorEmail?: string | null } = {
    counselorName: 'Assigned Counselor',
    counselorEmail: 'assigned.counselor@example.test',
  },
): DraftReviewDto {
  const board = patch.boardName ?? '';
  const counselorName = patch.counselor?.name ?? defaults.counselorName ?? '';
  const counselorEmail = patch.counselor?.email ?? defaults.counselorEmail ?? '';
  const counselorPhone = patch.counselor?.phone ?? '';
  const financeName = patch.finance?.name ?? 'Board Finance';
  const financeEmail = patch.finance?.email ?? 'finance@board.test';
  const req = (v: string): DraftFieldError | null =>
    v.trim() ? null : { code: 'FIELD_REQUIRED', message: 'This field is required.' };

  const fields: DraftReviewDto['fields'] = {
    boardName: field(board || null, board ? 'draft' : 'none', req(board)),
    'student.name': field('Sam Student', 'member_profile'),
    'student.email': field('sam.student@example.test', 'member_profile'),
    'counselor.name': field(counselorName || null, counselorName ? 'draft' : 'none', req(counselorName)),
    'counselor.email': field(counselorEmail || null, counselorEmail ? 'draft' : 'none', req(counselorEmail)),
    'counselor.phone': field(counselorPhone || null, counselorPhone ? 'draft' : 'none', req(counselorPhone)),
  };
  if (stage === 'j6') {
    fields['finance.name'] = field(financeName, 'draft', req(financeName));
    fields['finance.email'] = field(financeEmail, 'draft', req(financeEmail));
    fields.boardInvoiceArtifactId = field(null, 'none');
  }
  const complete = Object.values(fields).every((f) => !f?.error);
  return {
    stage,
    current: null,
    fields,
    blockers: [],
    complete,
    holds: [],
    versionHashIfSaved: complete ? HASH_A : null,
  };
}

function mockBillingRoutes(opts: {
  summary?: () => ReturnType<typeof emptyCaseSummary>;
  counselorDefaults?: { counselorName?: string | null; counselorEmail?: string | null };
  onSaveDraft?: (stage: 'j5' | 'j6', body: Record<string, unknown>) => DraftSaveDto;
} = {}) {
  const calls: Call[] = [];
  const getSummary = opts.summary ?? (() => emptyCaseSummary());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
      calls.push({ method, url, body });

      if (url === `${BASE}/cases` && method === 'GET') return jsonResponse({ cases: [caseItem] });
      if (url === CASE && method === 'GET') return jsonResponse(getSummary());
      if (url === `${CASE}/j5/draft/review` && method === 'POST') {
        return jsonResponse(buildReviewDto('j5', (body ?? {}) as Record<string, unknown>, opts.counselorDefaults));
      }
      if (url === `${CASE}/j6/draft/review` && method === 'POST') {
        return jsonResponse(buildReviewDto('j6', (body ?? {}) as Record<string, unknown>, opts.counselorDefaults));
      }
      if ((url === `${CASE}/j5/draft` || url === `${CASE}/j6/draft`) && method === 'PUT') {
        const stage = url.includes('/j5/') ? 'j5' : 'j6';
        const saved = opts.onSaveDraft?.(stage, (body ?? {}) as Record<string, unknown>);
        if (saved) return jsonResponse(saved, 201);
      }
      return jsonResponse({ code: 'NOT_FOUND', error: 'Not found' }, 404);
    }),
  );
  return calls;
}

async function openStageEditor(stage: 'j5' | 'j6') {
  const buttonName =
    stage === 'j5'
      ? /^(Create|Edit) J5 Quote\/Bid Letter\/Voucher Request/
      : /^(Create|Edit) J6 Invoice \/ Voucher Cover Letter/;
  const button = await screen.findByRole('button', { name: buttonName });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  return screen.findByRole('region', { name: `${stage.toUpperCase()} draft` });
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('J5 and J6 Workforce Solutions board & counselor auto-populate', () => {
  it.each(['j5', 'j6'] as const)(
    'lists both seeded boards and all five seeded counselors in %s and auto-populates all 4 fields when selecting a counselor',
    async (stage) => {
      mockBillingRoutes();
      render(
        <TwoStageBillingCase
          memberId={MEMBER_ID}
          memberName="Sam Student"
          memberEmail="sam.student@example.test"
          counselor={{ name: 'Assigned Counselor', email: 'assigned.counselor@example.test' }}
          enrolledPrograms={programs}
        />,
      );

      const editor = await openStageEditor(stage);
      const boardSelect = (await within(editor).findByLabelText('Saved Workforce Solutions boards')) as HTMLSelectElement;
      const counselorSelect = within(editor).getByLabelText('Saved board counselors') as HTMLSelectElement;

      const boardOptionValues = Array.from(boardSelect.options)
        .map((o) => o.value)
        .filter(Boolean);
      expect(boardOptionValues).toEqual([
        'Workforce Solutions Capital Area',
        'Workforce Solutions Rural Capital Area',
      ]);

      const counselorOptionValues = Array.from(counselorSelect.options)
        .map((o) => o.value)
        .filter(Boolean);
      expect(counselorOptionValues).toEqual(
        DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY.counselors.map((c) => c.email),
      );

      // Synthetic fixture is untouched on initial load.
      expect(within(editor).getByLabelText('Counselor name')).toHaveValue('Assigned Counselor');

      // Verify every single seeded counselor auto-populates board + name + email + phone.
      for (const seeded of DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY.counselors) {
        fireEvent.change(counselorSelect, { target: { value: seeded.email } });
        expect(within(editor).getByLabelText('Workforce Solutions board')).toHaveValue(seeded.boardName);
        expect(within(editor).getByLabelText('Counselor name')).toHaveValue(seeded.name);
        expect(within(editor).getByLabelText('Counselor email')).toHaveValue(seeded.email);
        expect(within(editor).getByLabelText('Counselor phone')).toHaveValue(seeded.phone);
        expect(within(editor).getByRole('button', { name: 'Remember board & counselor' })).toBeDisabled();
      }
    },
  );

  it('auto-populates Jamel McKnight when selecting Rural Capital Area, clears mismatched board counselor on switch, and normalizes WFS Capital Area on blur', async () => {
    mockBillingRoutes();
    render(
      <TwoStageBillingCase
        memberId={MEMBER_ID}
        memberName="Sam Student"
        memberEmail="sam.student@example.test"
        counselor={null}
        enrolledPrograms={programs}
      />,
    );

    const editor = await openStageEditor('j5');
    const boardSelect = await within(editor).findByLabelText('Saved Workforce Solutions boards');
    const boardInput = within(editor).getByLabelText('Workforce Solutions board');

    // Selecting Rural Capital Area (1 counselor) auto-populates Jamel McKnight.
    fireEvent.change(boardSelect, { target: { value: 'Workforce Solutions Rural Capital Area' } });
    expect(boardInput).toHaveValue('Workforce Solutions Rural Capital Area');
    expect(within(editor).getByLabelText('Counselor name')).toHaveValue('Jamel McKnight');
    expect(within(editor).getByLabelText('Counselor email')).toHaveValue('Jamel.McKnight@RuralCapital.net');
    expect(within(editor).getByLabelText('Counselor phone')).toHaveValue('(512) 244-2207');

    // Switching to multi-counselor Capital Area clears Rural Capital Area's counselor fields.
    fireEvent.change(boardSelect, { target: { value: 'Workforce Solutions Capital Area' } });
    expect(boardInput).toHaveValue('Workforce Solutions Capital Area');
    expect(within(editor).getByLabelText('Counselor name')).toHaveValue('');
    expect(within(editor).getByLabelText('Counselor email')).toHaveValue('');
    expect(within(editor).getByLabelText('Counselor phone')).toHaveValue('');

    // Typing shorthand alias normalizes on blur without disturbing free-typing mid-stroke.
    fireEvent.change(boardInput, { target: { value: 'WFS Capital Area' } });
    expect(boardInput).toHaveValue('WFS Capital Area');
    fireEvent.blur(boardInput);
    expect(boardInput).toHaveValue('Workforce Solutions Capital Area');

    // Exact counselor name on blur backfills empty sibling fields.
    const nameInput = within(editor).getByLabelText('Counselor name');
    fireEvent.change(nameInput, { target: { value: 'Makiya Battle' } });
    fireEvent.blur(nameInput);
    expect(within(editor).getByLabelText('Counselor email')).toHaveValue('Makiya.Battle@WFSCapitalArea.com');
    expect(within(editor).getByLabelText('Counselor phone')).toHaveValue('(512) 597-7260');
  });

  it('backfills empty fields on initial J5 load when readiness requestedBy matches a saved counselor, and attaches datalists to readiness & voucher forms', async () => {
    const summary = waitingOnMichaelSummary(true);
    summary.gates = openGates();
    summary.j5.current = null;
    summary.j5.readinessAttestation = {
      ...j5DraftSummary().j5.readinessAttestation!,
      counselorRequest: { requestedBy: 'Felicia Martin-Simmons', requestedOn: '2026-09-27', reference: 'REQ-FMS' },
    };

    mockBillingRoutes({
      summary: () => summary,
      counselorDefaults: { counselorName: null, counselorEmail: null },
    });

    render(
      <TwoStageBillingCase
        memberId={MEMBER_ID}
        memberName="Sam Student"
        memberEmail="sam.student@example.test"
        counselor={null}
        enrolledPrograms={programs}
      />,
    );

    // Check datalists on J5 readiness panel and Michael's VoucherDataForm.
    const readinessInput = await screen.findByLabelText('Counselor who requested the quote');
    expect(readinessInput).toHaveAttribute('list');
    const tasks = screen.getByLabelText('Waiting on Michael A. Brown');
    const voucherBoardInput = within(tasks).getByLabelText('Board name');
    expect(voucherBoardInput).toHaveAttribute('list');

    // Open J5 editor: Felicia Martin-Simmons from readinessAttestation.counselorRequest.requestedBy auto-populates!
    const editor = await openStageEditor('j5');
    expect(await within(editor).findByLabelText('Workforce Solutions board')).toHaveValue(
      'Workforce Solutions Capital Area',
    );
    expect(within(editor).getByLabelText('Counselor name')).toHaveValue('Felicia Martin-Simmons');
    expect(within(editor).getByLabelText('Counselor email')).toHaveValue('Felicia.Martin-Simmons@WFSCapitalArea.com');
    expect(within(editor).getByLabelText('Counselor phone')).toHaveValue('(512) 381-4246');
  });

  it('captures a brand-new board and counselor via "Remember board & counselor" AND via J5 Save draft so J6 immediately lists and auto-populates them', async () => {
    let summary = emptyCaseSummary();
    const calls = mockBillingRoutes({
      summary: () => summary,
      counselorDefaults: { counselorName: null, counselorEmail: null },
      onSaveDraft: (_stage, body) => {
        const counselor = body.counselor as { name: string; email: string; phone: string };
        const record = j5Draft({
          recipients: [
            { role: 'counselor', name: counselor.name, email: counselor.email, phone: counselor.phone },
            { role: 'student', name: 'Sam Student', email: 'sam.student@example.test', phone: null },
          ],
        });
        summary = {
          ...j5DraftSummary(),
          j5: { ...j5DraftSummary().j5, current: record },
        };
        return { created: true, record, versionHash: HASH_A, holds: [] };
      },
    });

    render(
      <TwoStageBillingCase
        memberId={MEMBER_ID}
        memberName="Sam Student"
        memberEmail="sam.student@example.test"
        counselor={null}
        enrolledPrograms={programs}
      />,
    );

    // 1) Capture via "Remember board & counselor" before saving draft (no network fetch!)
    const j5Editor = await openStageEditor('j5');
    fireEvent.change(await within(j5Editor).findByLabelText('Workforce Solutions board'), {
      target: { value: 'Workforce Solutions Heart of Texas' },
    });
    fireEvent.change(within(j5Editor).getByLabelText('Counselor name'), { target: { value: 'Taylor Reed' } });
    fireEvent.change(within(j5Editor).getByLabelText('Counselor email'), {
      target: { value: 'Taylor.Reed@HOTWorkforce.com' },
    });
    fireEvent.change(within(j5Editor).getByLabelText('Counselor phone'), { target: { value: '2542965300' } });

    const rememberBtn = within(j5Editor).getByRole('button', { name: 'Remember board & counselor' });
    expect(rememberBtn).toBeEnabled();
    const callCountBeforeRemember = calls.length;
    fireEvent.click(rememberBtn);
    expect(calls.length).toBe(callCountBeforeRemember);
    expect(rememberBtn).toBeDisabled();
    expect(within(j5Editor).getByText('Saved to Workforce board and counselor list.')).toBeInTheDocument();

    const defaultKey = billingDirectoryStorageKey();
    expect(defaultKey).toBe(`${BILLING_BOARD_COUNSELOR_STORAGE_KEY}:default`);
    const stored = JSON.parse(window.localStorage.getItem(defaultKey) ?? '{}');
    expect(stored.boards).toContain('Workforce Solutions Heart of Texas');

    // Open J6 immediately (even before J5 is saved): selecting the new board auto-populates Taylor Reed!
    const j6EditorBeforeSave = await openStageEditor('j6');
    const j6BoardSelect = await within(j6EditorBeforeSave).findByLabelText('Saved Workforce Solutions boards');
    fireEvent.change(j6BoardSelect, { target: { value: 'Workforce Solutions Heart of Texas' } });
    expect(within(j6EditorBeforeSave).getByLabelText('Workforce Solutions board')).toHaveValue(
      'Workforce Solutions Heart of Texas',
    );
    expect(within(j6EditorBeforeSave).getByLabelText('Counselor name')).toHaveValue('Taylor Reed');
    expect(within(j6EditorBeforeSave).getByLabelText('Counselor email')).toHaveValue('Taylor.Reed@HOTWorkforce.com');
    expect(within(j6EditorBeforeSave).getByLabelText('Counselor phone')).toHaveValue('(254) 296-5300');

    // 2) Capture a second new board + counselor automatically when saving J5 draft!
    const j5EditorAgain = await openStageEditor('j5');
    fireEvent.change(await within(j5EditorAgain).findByLabelText('Workforce Solutions board'), {
      target: { value: 'Workforce Solutions Alamo' },
    });
    fireEvent.change(within(j5EditorAgain).getByLabelText('Counselor name'), { target: { value: 'Jordan Vela' } });
    fireEvent.change(within(j5EditorAgain).getByLabelText('Counselor email'), {
      target: { value: 'Jordan.Vela@WSAlamo.org' },
    });
    fireEvent.change(within(j5EditorAgain).getByLabelText('Counselor phone'), { target: { value: '(210) 272-3260' } });

    const saveBtn = within(j5EditorAgain).getByRole('button', { name: 'Save draft' });
    await waitFor(() => expect(saveBtn).toBeEnabled());
    fireEvent.click(saveBtn);
    await within(j5EditorAgain).findByRole('link', { name: 'Open DRAFT PDF' });

    // Opening J6 now immediately lists Workforce Solutions Alamo AND auto-populates both board and counselor!
    const j6EditorAfterSave = await openStageEditor('j6');
    expect(await within(j6EditorAfterSave).findByLabelText('Workforce Solutions board')).toHaveValue(
      'Workforce Solutions Alamo',
    );
    expect(within(j6EditorAfterSave).getByLabelText('Counselor name')).toHaveValue('Jordan Vela');
    expect(within(j6EditorAfterSave).getByLabelText('Counselor email')).toHaveValue('Jordan.Vela@WSAlamo.org');
    expect(within(j6EditorAfterSave).getByLabelText('Counselor phone')).toHaveValue('(210) 272-3260');
  });

  it('isolates remembered localStorage boards/counselors per organizationId across tenants', async () => {
    mockBillingRoutes({ counselorDefaults: { counselorName: null, counselorEmail: null } });
    const view = render(
      <TwoStageBillingCase
        memberId={MEMBER_ID}
        organizationId="org-alpha"
        memberName="Sam Student"
        memberEmail="sam.student@example.test"
        counselor={null}
        enrolledPrograms={programs}
      />,
    );

    const j5Alpha = await openStageEditor('j5');
    fireEvent.change(await within(j5Alpha).findByLabelText('Workforce Solutions board'), {
      target: { value: 'Workforce Solutions Alpha Only' },
    });
    fireEvent.click(within(j5Alpha).getByRole('button', { name: 'Remember board & counselor' }));
    expect(window.localStorage.getItem('wap.billing.boardCounselorDirectory.v1:org-alpha')).toContain(
      'Workforce Solutions Alpha Only',
    );
    expect(window.localStorage.getItem('wap.billing.boardCounselorDirectory.v1:org-bravo')).toBeNull();

    view.rerender(
      <TwoStageBillingCase
        memberId={MEMBER_ID}
        organizationId="org-bravo"
        memberName="Sam Student"
        memberEmail="sam.student@example.test"
        counselor={null}
        enrolledPrograms={programs}
      />,
    );

    const boardSelectBravo = (await within(j5Alpha).findByLabelText(
      'Saved Workforce Solutions boards',
    )) as HTMLSelectElement;
    // Wait for org-bravo effect to flush and reset storedDirectory.
    await waitFor(() =>
      expect(Array.from(boardSelectBravo.options).map((o) => o.value)).not.toContain('Workforce Solutions Alpha Only'),
    );
  });
});
