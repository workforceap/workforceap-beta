import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import TwoStageBillingCase, { type EnrolledProgram } from '@/app/admin/members/[id]/billing/TwoStageBillingCase';
import TwoStageDocumentReview from '@/app/admin/members/[id]/billing/TwoStageDocumentReview';
import type { ContactSource, DraftFieldError, DraftReviewDto, DraftSaveDto } from '@/lib/billing/twoStage/dto';
import { CASE_ID, HASH_A, J5_RECORD_ID, MEMBER_ID, emptyCaseSummary, j5Draft, j5DraftSummary, jsonResponse, openGates } from '../fixtures/billing/twoStageSummary';

/**
 * Route integration of the M4 container: fetch is mocked at the network
 * boundary and every request is checked against the M3 route contract
 * (paths, methods, bodies), including the honest "not enabled" state.
 */

type Call = { method: string; url: string; body: unknown };

function mockRoutes(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
      const call = { method, url, body };
      calls.push(call);
      return handler(call);
    }),
  );
  return calls;
}

const BASE = `/api/admin/members/${MEMBER_ID}/billing/two-stage`;
const CASE = `${BASE}/cases/${CASE_ID}`;
const caseItem = { id: CASE_ID, programSlug: 'google-it-support-professional-certificate', className: 'Google IT Support Professional Certificate', createdAt: '2026-09-28T14:00:00.000Z', progress: emptyCaseSummary().progress };
const programs: EnrolledProgram[] = [{ slug: 'google-it-support-professional-certificate', title: 'Google IT Support Professional Certificate', billingTerms: { available: true, reason: null } }];

function renderCase(enrolledPrograms = programs) {
  return render(
    <TwoStageBillingCase
      memberId={MEMBER_ID}
      memberName="Sam Student"
      memberEmail="sam.student@example.test"
      counselor={{ name: 'Assigned Counselor', email: 'assigned.counselor@example.test' }}
      enrolledPrograms={enrolledPrograms}
    />,
  );
}

async function openEditor(stage: 'j5' | 'j6' = 'j5') {
  const name = stage === 'j5' ? 'Create J5 Quote/Bid Letter/Voucher Request' : 'Create J6 Invoice / Voucher Cover Letter';
  await waitFor(() => expect(screen.getByRole('button', { name })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name }));
  return screen.findByRole('region', { name: `${stage.toUpperCase()} draft` });
}

const field = (value: string | null, source: ContactSource, error: DraftFieldError | null = null) => ({ value, source, error });

function reviewDto(overrides: Partial<DraftReviewDto> = {}): DraftReviewDto {
  return {
    stage: 'j5',
    current: null,
    fields: {
      boardName: field(null, 'none', { code: 'FIELD_REQUIRED', message: 'This field is required.' }),
      'student.name': field('Sam Student', 'member_profile'),
      'student.email': field('sam.student@example.test', 'member_profile'),
      'counselor.name': field('Assigned Counselor', 'assigned_counselor'),
      'counselor.email': field('assigned.counselor@example.test', 'assigned_counselor'),
      'counselor.phone': field(null, 'none', { code: 'FIELD_REQUIRED', message: 'This field is required.' }),
    },
    blockers: [],
    complete: false,
    holds: [],
    versionHashIfSaved: null,
    ...overrides,
  };
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

const missingReadiness = { code: 'J5_READINESS_MISSING' as const, message: 'Record the J5 readiness attestation (with the confirmed class start date) first.', hardHold: false };

function validReview(complete = true): DraftReviewDto {
  return reviewDto({
    complete,
    versionHashIfSaved: complete ? HASH_A : null,
    blockers: complete ? [] : [missingReadiness],
    fields: { ...reviewDto().fields, boardName: field('Original Board', 'draft'), 'counselor.phone': field('555', 'draft') },
  });
}

function recordedReadinessSummary() {
  const base = emptyCaseSummary();
  return { ...base, j5: { ...base.j5, readinessAttestation: j5DraftSummary().j5.readinessAttestation } };
}

function recordReadiness() {
  const disclosure = screen.getByText(/^(Record J5 readiness|J5 readiness \(recorded\))$/).closest('details')!;
  disclosure.open = true;
  const panel = within(disclosure);
  fireEvent.change(panel.getByLabelText('Confirmed class start date'), { target: { value: '2026-09-30' } });
  fireEvent.change(panel.getByLabelText('Counselor who requested the quote'), { target: { value: 'Sample Counselor' } });
  fireEvent.change(panel.getByLabelText('Date of the request'), { target: { value: '2026-09-29' } });
  fireEvent.change(panel.getByLabelText('Request reference'), { target: { value: 'SAMPLE-REQUEST' } });
  fireEvent.change(panel.getByLabelText('Evidence reference'), { target: { value: 'SAMPLE-EVIDENCE' } });
  fireEvent.click(panel.getByLabelText('The student is approved and ready for training.'));
  fireEvent.click(panel.getByLabelText('I confirm these facts are recorded accurately.'));
  fireEvent.click(panel.getByRole('button', { name: 'Record readiness' }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('two-stage billing container (route integration)', () => {
  it('offers both PDF previews and downloads immediately, with no case or enrollment', async () => {
    const calls = mockRoutes(() => jsonResponse({ cases: [] }));
    renderCase([]);
    const preview = within(screen.getByRole('region', { name: 'Preview documents' }));
    for (const stage of ['j5', 'j6']) {
      const link = preview.getByRole('link', { name: `Preview ${stage.toUpperCase()} PDF` });
      expect(link).toHaveAttribute('href', `${BASE}/${stage}/preview`);
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).not.toHaveAttribute('aria-disabled', 'true');
      expect(preview.getByRole('link', { name: `Download ${stage.toUpperCase()} PDF` }))
        .toHaveAttribute('href', `${BASE}/${stage}/preview?download=1`);
    }
    await screen.findByText(/no program enrollment on file/);
    expect(preview.getByRole('link', { name: 'Preview J5 PDF' })).toBeVisible();
    expect(preview.getByRole('link', { name: 'Preview J6 PDF' })).toBeVisible();
    expect(calls).toEqual([{ url: `${BASE}/cases`, method: 'GET', body: undefined }]);
  });

  it('keeps both top PDF previews and downloads on the selected billing case', async () => {
    const secondCaseId = '99999999-9999-4999-8999-999999999999';
    const secondCase = { ...caseItem, id: secondCaseId, className: 'Second program' };
    const secondSummary = j5DraftSummary();
    secondSummary.case.id = secondCaseId;
    mockRoutes((call) => {
      if (call.url === `${BASE}/cases`) return jsonResponse({ cases: [caseItem, secondCase] });
      if (call.url === `${BASE}/cases/${secondCaseId}`) return jsonResponse(secondSummary);
      return jsonResponse(j5DraftSummary());
    });
    renderCase();
    const preview = within(screen.getByRole('region', { name: 'Preview documents' }));
    const expectCaseLinks = (caseId: string) => {
      for (const stage of ['j5', 'j6']) {
        const path = `${BASE}/${stage}/preview?caseId=${caseId}`;
        expect(preview.getByRole('link', { name: `Preview ${stage.toUpperCase()} PDF` })).toHaveAttribute('href', path);
        expect(preview.getByRole('link', { name: `Download ${stage.toUpperCase()} PDF` })).toHaveAttribute('href', `${path}&download=1`);
      }
    };
    await waitFor(() => expectCaseLinks(CASE_ID));
    fireEvent.change(screen.getByLabelText('Billing case'), { target: { value: secondCaseId } });
    await waitFor(() => expectCaseLinks(secondCaseId));
    expect(screen.getByLabelText('Billing case')).toHaveValue(secondCaseId);
  });

  it('fixes the class end at six calendar months after the entered start, including month ends', async () => {
    mockRoutes((c) => c.url === `${BASE}/cases` ? jsonResponse({ cases: [caseItem] }) : jsonResponse(j5DraftSummary()));
    renderCase();
    const start = await screen.findByLabelText('Actual class start date');
    const end = within(start.closest('details')!).getByLabelText('Calculated class end date');
    expect(end).toHaveAttribute('readonly');
    expect(end).toHaveValue('');
    fireEvent.change(start, { target: { value: '2026-10-31' } });
    expect(end).toHaveValue('2027-04-30');
    fireEvent.change(start, { target: { value: '2027-08-31' } });
    expect(end).toHaveValue('2028-02-29');
    fireEvent.change(start, { target: { value: '' } });
    expect(end).toHaveValue('');
  });

  it('shows the approved class, recorded dates and fixed costs while creating J5', async () => {
    mockRoutes((c) => c.url === `${BASE}/cases` ? jsonResponse({ cases: [caseItem] })
      : c.url.endsWith('/draft/review') ? jsonResponse(reviewDto()) : jsonResponse(j5DraftSummary()));
    renderCase();
    const edit = await screen.findByRole('button', { name: 'Edit J5 Quote/Bid Letter/Voucher Request draft' });
    fireEvent.click(edit);
    const editor = within(await screen.findByRole('region', { name: 'J5 draft' }));
    const facts = editor.getByRole('region', { name: 'J5 class and cost summary' });
    expect(facts).toHaveTextContent('Google IT Support Professional Certificate');
    expect(facts).toHaveTextContent('Learn IT support skills in this approved program.');
    expect(facts).toHaveTextContent('Planned class start2026-10-05');
    expect(facts).toHaveTextContent('Calculated class end2027-04-05');
    expect(facts).toHaveTextContent('Training and Fees$7,500.00');
    expect(facts).toHaveTextContent('Books & Supplies$0.00');
    expect(facts).toHaveTextContent('Total Required Cost$7,500.00');
  });

  it('marks unrecorded dates as missing and keeps J6 on its single tuition item', async () => {
    mockRoutes((c) => c.url === `${BASE}/cases` ? jsonResponse({ cases: [caseItem] })
      : c.url.endsWith('/draft/review') ? jsonResponse(reviewDto({ stage: 'j6' })) : jsonResponse(emptyCaseSummary()));
    renderCase();
    const editor = within(await openEditor('j6'));
    const facts = editor.getByRole('region', { name: 'J6 class and cost summary' });
    expect(facts).toHaveTextContent('Actual class startNot provided');
    expect(facts).toHaveTextContent('Calculated class endNot provided');
    expect(facts).toHaveTextContent('Tuition & Fees$7,500.00');
    expect(facts).not.toHaveTextContent('Books & Supplies');
    expect(facts).not.toHaveTextContent('Class description');
  });

  it('opens and downloads a mock of the exact saved J5 without opening the editor or taking a signing action', async () => {
    const calls = mockRoutes((c) => c.url === `${BASE}/cases`
      ? jsonResponse({ cases: [caseItem] })
      : jsonResponse(j5DraftSummary()));
    renderCase();

    const review = await screen.findByRole('region', { name: 'J5 document review' });
    const path = `${CASE}/j5/draft/preview?recordId=${j5Draft().recordId}&versionHash=${HASH_A}&mode=mock`;
    expect(within(review).getByRole('link', { name: 'Download mock J5 PDF' })).toHaveAttribute('href', `${path}&download=1`);
    expect(within(review).getByRole('link', { name: 'Open mock J5 PDF in a new tab' })).toHaveAttribute('href', path);
    expect(review).toHaveTextContent('This mock PDF uses your saved J5 details for review only. It does not sign, send, or change any records.');
    expect(screen.queryByRole('region', { name: 'J5 draft' })).toBeNull();
    fireEvent.click(within(review).getByRole('button', { name: 'View mock J5 PDF' }));
    expect(screen.getByTitle('J5 MOCK PDF review')).toHaveAttribute('src', path);
    expect(within(review).getByRole('button', { name: 'Hide mock J5 PDF' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Sign J5' })).toBeDisabled();
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('keeps J6 draft review on its existing saved draft path without mock mode', () => {
    const current = j5Draft({ documentNumber: 'WAP-I-2026-0001' });
    render(<TwoStageDocumentReview memberId={MEMBER_ID} caseId={CASE_ID} stage="j6" current={current} />);
    const review = screen.getByRole('region', { name: 'J6 document review' });
    const path = `${CASE}/j6/draft/preview?recordId=${current.recordId}&versionHash=${HASH_A}`;
    expect(within(review).getByRole('link', { name: 'Download J6 draft PDF' })).toHaveAttribute('href', `${path}&download=1`);
    expect(within(review).getByRole('link', { name: 'Open J6 PDF in a new tab' })).toHaveAttribute('href', path);
    fireEvent.click(within(review).getByRole('button', { name: 'View J6 PDF' }));
    expect(screen.getByTitle('J6 DRAFT PDF review')).toHaveAttribute('src', path);
  });

  it('offers the exact archived signed J5 for download even when email delivery is disabled', async () => {
    const summary = j5DraftSummary();
    const draft = j5Draft();
    const path = `${CASE}/files/signed-j5`;
    summary.j5.current = j5Draft({ status: 'signed', signed: {
      signedAt: '2026-09-28T16:00:00.000Z', signedBy: draft.createdBy, signatureMethod: 'approved_image',
      artifact: { id: 'signed-j5', kind: 'j5_signed_pdf', source: 'rendered', fileName: 'J5-signed.pdf', byteLength: 500,
        sha256: HASH_A, createdBy: draft.createdBy, createdAt: draft.createdAt, downloadPath: path },
    } });
    const calls = mockRoutes((c) => c.url === `${BASE}/cases` ? jsonResponse({ cases: [caseItem] }) : jsonResponse(summary));
    renderCase();

    const review = await screen.findByRole('region', { name: 'J5 document review' });
    expect(within(review).getByRole('link', { name: 'Download signed J5 PDF' })).toHaveAttribute('href', `${path}?download=1`);
    fireEvent.click(within(review).getByRole('button', { name: 'View J5 PDF' }));
    expect(screen.getByTitle('J5 signed PDF review')).toHaveAttribute('src', path);
    expect(screen.getByRole('button', { name: 'Send J5' })).toBeDisabled();
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it.each(['voided', 'superseded'] as const)('does not offer a %s signed J5 as ready to send', async (status) => {
    const summary = j5DraftSummary();
    const draft = j5Draft();
    summary.j5.current = j5Draft({ status, signed: {
      signedAt: '2026-09-28T16:00:00.000Z', signedBy: draft.createdBy, signatureMethod: 'approved_image',
      artifact: { id: 'closed-j5', kind: 'j5_signed_pdf', source: 'rendered', fileName: 'J5-signed.pdf', byteLength: 500,
        sha256: HASH_A, createdBy: draft.createdBy, createdAt: draft.createdAt, downloadPath: `${CASE}/files/closed-j5` },
    } });
    mockRoutes((c) => c.url === `${BASE}/cases` ? jsonResponse({ cases: [caseItem] }) : jsonResponse(summary));
    renderCase();
    await screen.findByRole('button', { name: 'Create J5 Quote/Bid Letter/Voucher Request' });
    expect(screen.queryByRole('region', { name: 'J5 document review' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Download signed J5 PDF' })).toBeNull();
  });

  it('refreshes an open J5 review after recording readiness without losing typed fields or requiring another edit', async () => {
    let recorded = false;
    let refreshedReviewRequested = false;
    const refreshedReview = deferredResponse();
    const calls = mockRoutes((c) => {
      if (c.url === `${BASE}/cases`) return jsonResponse({ cases: [caseItem] });
      if (c.url === CASE) return jsonResponse(recorded ? recordedReadinessSummary() : emptyCaseSummary());
      if (c.url === `${CASE}/attestations/j5-readiness`) { recorded = true; return jsonResponse({}); }
      if (c.url.endsWith('/j5/draft/review')) {
        if (recorded) { refreshedReviewRequested = true; return refreshedReview.promise; }
        return jsonResponse(validReview(false));
      }
      throw new Error(`Unexpected request: ${c.method} ${c.url}`);
    });
    renderCase();
    const editor = await openEditor();
    fireEvent.change(await within(editor).findByLabelText('Workforce Solutions board'), { target: { value: 'My unsaved board' } });
    fireEvent.change(within(editor).getByLabelText('Counselor name'), { target: { value: 'My unsaved counselor' } });
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith('/draft/review')).at(-1)?.body).toMatchObject({ boardName: 'My unsaved board' }));
    recordReadiness();
    expect(await screen.findByText('J5 readiness (recorded)')).toBeInTheDocument();
    await waitFor(() => expect(refreshedReviewRequested).toBe(true));
    const save = within(editor).getByRole('button', { name: 'Save draft' });
    expect(save).toBeDisabled();
    expect(calls.filter((c) => c.url.endsWith('/draft/review')).at(-1)?.body).toMatchObject({ boardName: 'My unsaved board', counselor: { name: 'My unsaved counselor' } });
    await act(async () => { refreshedReview.resolve(jsonResponse(validReview())); });
    await waitFor(() => expect(save).toBeEnabled());
    expect(within(editor).getByLabelText('Workforce Solutions board')).toHaveValue('My unsaved board');
    expect(within(editor).getByLabelText('Counselor name')).toHaveValue('My unsaved counselor');
    expect(within(editor).queryByText(missingReadiness.message)).not.toBeInTheDocument();
    expect(calls.filter((c) => c.method === 'PUT' || /\/(sign|send|freeze)$/.test(c.url))).toHaveLength(0);
  });

  it('ignores a late pre-attestation review after the refreshed review clears the readiness blocker', async () => {
    let recorded = false;
    let obsoleteRequested = false;
    let refreshedReviewRequested = false;
    const obsolete = deferredResponse();
    const calls = mockRoutes((c) => {
      if (c.url === `${BASE}/cases`) return jsonResponse({ cases: [caseItem] });
      if (c.url === CASE) return jsonResponse(recorded ? recordedReadinessSummary() : emptyCaseSummary());
      if (c.url === `${CASE}/attestations/j5-readiness`) { recorded = true; return jsonResponse({}); }
      if (c.url.endsWith('/j5/draft/review')) {
        if (recorded) { refreshedReviewRequested = true; return jsonResponse(validReview()); }
        if ((c.body as { boardName?: string }).boardName === 'Unsaved board') { obsoleteRequested = true; return obsolete.promise; }
        return jsonResponse(validReview(false));
      }
      throw new Error(`Unexpected request: ${c.method} ${c.url}`);
    });
    renderCase();
    const editor = await openEditor();
    fireEvent.change(await within(editor).findByLabelText('Workforce Solutions board'), { target: { value: 'Unsaved board' } });
    await waitFor(() => expect(obsoleteRequested).toBe(true));
    recordReadiness();
    await waitFor(() => expect(refreshedReviewRequested).toBe(true));
    const save = within(editor).getByRole('button', { name: 'Save draft' });
    await waitFor(() => expect(save).toBeEnabled());
    // The network mock deliberately ignores AbortSignal and delivers the old response.
    await act(async () => { obsolete.resolve(jsonResponse(validReview(false))); });
    expect(save).toBeEnabled();
    expect(within(editor).queryByText(missingReadiness.message)).not.toBeInTheDocument();
    expect(within(editor).getByLabelText('Workforce Solutions board')).toHaveValue('Unsaved board');
    expect(calls.filter((c) => /\/(sign|send|freeze)$/.test(c.url))).toHaveLength(0);
  });

  it('blocks a previously complete draft when the refreshed review fails and retries with the same inputs', async () => {
    let corrected = false;
    let refreshedReviewRequested = false;
    let failReview = true;
    const refreshedReview = deferredResponse();
    const calls = mockRoutes((c) => {
      if (c.url === `${BASE}/cases`) return jsonResponse({ cases: [caseItem] });
      if (c.url === CASE) return jsonResponse(recordedReadinessSummary());
      if (c.url === `${CASE}/attestations/j5-readiness`) { corrected = true; return jsonResponse({}); }
      if (c.url.endsWith('/j5/draft/review')) {
        if (corrected && failReview) { refreshedReviewRequested = true; return refreshedReview.promise; }
        return jsonResponse(validReview());
      }
      throw new Error(`Unexpected request: ${c.method} ${c.url}`);
    });
    renderCase();
    const editor = await openEditor();
    fireEvent.change(await within(editor).findByLabelText('Workforce Solutions board'), { target: { value: 'Keep this board' } });
    const save = within(editor).getByRole('button', { name: 'Save draft' });
    await waitFor(() => expect(save).toBeEnabled());
    recordReadiness();
    await waitFor(() => expect(refreshedReviewRequested).toBe(true));
    expect(save).toBeDisabled();
    await act(async () => { refreshedReview.resolve(jsonResponse({ code: 'INTERNAL_ERROR', error: 'Review temporarily unavailable.' }, 503)); });
    expect(await within(editor).findByRole('alert')).toHaveTextContent('Review temporarily unavailable.');
    expect(save).toBeDisabled();
    fireEvent.submit(save.closest('form')!);
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    expect(within(editor).getByLabelText('Workforce Solutions board')).toHaveValue('Keep this board');
    failReview = false;
    fireEvent.click(within(editor).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(save).toBeEnabled());
    expect(calls.filter((c) => c.url.endsWith('/draft/review')).at(-1)?.body).toMatchObject({ boardName: 'Keep this board' });
    expect(within(editor).getByLabelText('Workforce Solutions board')).toHaveValue('Keep this board');
  });

  it('does not let a queued field review cancel an explicit draft reload', async () => {
    let loadCount = 0;
    const reloaded = deferredResponse();
    const calls = mockRoutes((c) => {
      if (c.url === `${BASE}/cases`) return jsonResponse({ cases: [caseItem] });
      if (c.url === CASE) return jsonResponse(recordedReadinessSummary());
      if (c.url.endsWith('/j5/draft/review')) {
        if (Object.keys(c.body as object).length === 0 && ++loadCount === 2) return reloaded.promise;
        return jsonResponse(validReview());
      }
      if (c.method === 'PUT') return jsonResponse({ code: 'DRAFT_CONFLICT', error: 'The draft changed. Reload it first.' }, 409);
      throw new Error(`Unexpected request: ${c.method} ${c.url}`);
    });
    renderCase();
    const editor = await openEditor();
    const save = await within(editor).findByRole('button', { name: 'Save draft' });
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith('/draft/review')).at(-1)?.body).toMatchObject({ boardName: 'Original Board' }));
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    const reload = await within(editor).findByRole('button', { name: 'Reload the draft' });
    fireEvent.change(within(editor).getByLabelText('Workforce Solutions board'), { target: { value: 'Discard on reload' } });
    fireEvent.click(reload);
    await waitFor(() => expect(loadCount).toBe(2));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    expect(calls.filter((c) => c.url.endsWith('/draft/review')).at(-1)?.body).toEqual({});
    expect(save).toBeDisabled();
    // The old fields remain visible while reloading; their cleanup must not cancel it.
    fireEvent.change(within(editor).getByLabelText('Workforce Solutions board'), { target: { value: 'Typed during reload' } });
    const dto = validReview();
    dto.fields.boardName = field('Reloaded Board', 'draft');
    await act(async () => { reloaded.resolve(jsonResponse(dto)); });
    await waitFor(() => expect(within(editor).getByLabelText('Workforce Solutions board')).toHaveValue('Reloaded Board'));
    fireEvent.change(within(editor).getByLabelText('Workforce Solutions board'), { target: { value: 'After reload' } });
    await waitFor(() => expect(save).toBeEnabled());
    expect(calls.filter((c) => c.url.endsWith('/draft/review')).at(-1)?.body).toMatchObject({ boardName: 'After reload' });
  });

  it('retries a failed explicit reload as a load and resumes live review afterward', async () => {
    let loadCount = 0;
    const calls = mockRoutes((c) => {
      if (c.url === `${BASE}/cases`) return jsonResponse({ cases: [caseItem] });
      if (c.url === CASE) return jsonResponse(recordedReadinessSummary());
      if (c.url.endsWith('/j5/draft/review')) {
        if (Object.keys(c.body as object).length === 0) {
          loadCount++;
          if (loadCount === 2) return jsonResponse({ code: 'INTERNAL_ERROR', error: 'Reload temporarily unavailable.' }, 503);
          if (loadCount === 3) {
            const dto = validReview();
            dto.fields.boardName = field('Reloaded Board', 'draft');
            return jsonResponse(dto);
          }
        }
        return jsonResponse(validReview());
      }
      if (c.method === 'PUT') return jsonResponse({ code: 'DRAFT_CONFLICT', error: 'The draft changed. Reload it first.' }, 409);
      throw new Error(`Unexpected request: ${c.method} ${c.url}`);
    });
    renderCase();
    const editor = await openEditor();
    const save = await within(editor).findByRole('button', { name: 'Save draft' });
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith('/draft/review')).at(-1)?.body).toMatchObject({ boardName: 'Original Board' }));
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    fireEvent.click(await within(editor).findByRole('button', { name: 'Reload the draft' }));
    expect(await within(editor).findByRole('alert')).toHaveTextContent('Reload temporarily unavailable.');
    expect(save).toBeDisabled();
    fireEvent.click(within(editor).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(loadCount).toBe(3));
    expect(within(editor).getByLabelText('Workforce Solutions board')).toHaveValue('Reloaded Board');
    fireEvent.change(within(editor).getByLabelText('Workforce Solutions board'), { target: { value: 'After retry' } });
    await waitFor(() => expect(save).toBeEnabled());
    expect(calls.filter((c) => c.url.endsWith('/draft/review')).at(-1)?.body).toMatchObject({ boardName: 'After retry' });
  });

  it('says billing is not enabled yet when the migration gate is closed, and sends nothing else', async () => {
    const message = 'J5/J6 billing is not available in this environment yet (its database migration is not applied).';
    const calls = mockRoutes(() => jsonResponse({ code: 'MIGRATION_NOT_APPLIED', error: message }, 503));
    renderCase();

    expect(await screen.findByRole('heading', { name: 'J5/J6 billing isn’t enabled here yet' })).toBeInTheDocument();
    const j5 = screen.getByRole('button', { name: 'Create J5 Quote/Bid Letter/Voucher Request' });
    expect(j5).toBeDisabled();
    expect(j5).toHaveAccessibleDescription(message);
    expect(screen.getByRole('button', { name: 'Create J6 Invoice / Voucher Cover Letter' })).toBeDisabled();
    expect(calls).toEqual([{ method: 'GET', url: `${BASE}/cases`, body: undefined }]);
  });

  it('shows a failed load as a failure with Reload, not as "not enabled"', async () => {
    let fail = true;
    mockRoutes((c) => {
      if (fail) return new Response('<html>502</html>', { status: 502 });
      if (c.url === `${BASE}/cases`) return jsonResponse({ cases: [caseItem] });
      return jsonResponse(emptyCaseSummary());
    });
    renderCase();
    expect(await screen.findByRole('heading', { name: 'The billing case could not be loaded' })).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(await screen.findByRole('region', { name: 'Release gates' })).toBeInTheDocument();
  });

  it('opens a case for the enrolled program only when asked, then loads its summary', async () => {
    let opened = false;
    const calls = mockRoutes((c) => {
      if (c.url === `${BASE}/cases` && c.method === 'GET') return jsonResponse({ cases: opened ? [caseItem] : [] });
      if (c.url === `${BASE}/cases` && c.method === 'POST') {
        opened = true;
        return jsonResponse({ case: caseItem }, 201);
      }
      if (c.url === CASE) return jsonResponse(emptyCaseSummary());
      return jsonResponse({ code: 'NOT_FOUND', error: 'This item was not found.' }, 404);
    });
    renderCase();

    const open = await screen.findByRole('button', { name: 'Open billing case for Google IT Support Professional Certificate' });
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
    fireEvent.click(open);
    expect(await screen.findByRole('region', { name: 'Release gates' })).toBeInTheDocument();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${BASE}/cases`, `POST ${BASE}/cases`, `GET ${BASE}/cases`, `GET ${CASE}`]);
    expect(calls[1].body).toEqual({ programSlug: 'google-it-support-professional-certificate' });
  });

  it('cannot open a case without an enrolled program', async () => {
    mockRoutes(() => jsonResponse({ cases: [] }));
    renderCase([]);
    expect(await screen.findByText(/no program enrollment on file/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open billing case' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Review program assignment' })).toHaveAttribute('href', `/admin/members/${MEMBER_ID}?tab=program`);
  });

  it('explains unavailable approved terms before case creation and keeps unsigned previews available', async () => {
    const calls = mockRoutes(() => jsonResponse({ cases: [] }));
    renderCase([{ slug: 'comptia-network-professional-certificate', title: 'CompTIA Net+', billingTerms: { available: false, reason: 'No approved syllabus is available for this program.' } }]);
    const open = await screen.findByRole('button', { name: 'Open billing case for CompTIA Net+' });
    expect(open).toBeDisabled();
    expect(open).toHaveAccessibleDescription(/No approved syllabus.*Ask the program owner/);
    fireEvent.click(open);
    expect(calls.filter((call) => call.method !== 'GET')).toHaveLength(0);
    expect(screen.getByRole('link', { name: 'Preview J5 PDF' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Preview J6 PDF' })).toBeInTheDocument();
  });

  it('uses the selected program capability when switching from unavailable to approved terms', async () => {
    const calls = mockRoutes((call) => call.method === 'POST' ? jsonResponse({ case: caseItem }, 201) : jsonResponse({ cases: [] }));
    renderCase([{ slug: 'missing-terms', title: 'Pending program', billingTerms: { available: false, reason: 'Approved terms are pending.' } }, ...programs]);
    const open = await screen.findByRole('button', { name: 'Open billing case' });
    expect(open).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Program'), { target: { value: programs[0].slug } });
    expect(open).toBeEnabled();
    fireEvent.click(open);
    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true));
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({ programSlug: programs[0].slug });
  });

  it('opens an overnight draft in the existing editor and requires CAS save plus a fresh signature review', async () => {
    const newHash = 'b'.repeat(64);
    const staleMessage = 'The J5 is dated the day it is signed. Save the draft again today before signing.';
    const oldRecord = j5Draft();
    let summary = j5DraftSummary({ gates: openGates(), viewer: { isExecutiveSigner: true, isDesignatedSigner: true } });
    summary.j5 = { ...summary.j5, canSign: false, blockers: [{ code: 'J5_ISSUE_DATE_NOT_TODAY', message: staleMessage, hardHold: false }] };
    let updated = false;
    const calls = mockRoutes((call) => {
      if (call.url === `${BASE}/cases`) return jsonResponse({ cases: [caseItem] });
      if (call.url === CASE) return jsonResponse(summary);
      if (call.url.endsWith('/j5/draft/review')) return jsonResponse({ ...validReview(true), current: updated ? j5Draft({ versionHash: newHash }) : oldRecord, versionHashIfSaved: newHash });
      if (call.method === 'PUT') {
        updated = true;
        const record = j5Draft({ versionHash: newHash });
        summary = { ...summary, j5: { ...summary.j5, current: record, canSign: true, blockers: [] } };
        return jsonResponse({ created: false, record, versionHash: newHash, holds: [] });
      }
      if (call.url.endsWith('/j5/freeze')) return jsonResponse({ recordId: J5_RECORD_ID, version: 1, versionHash: newHash, documentTitle: 'Quote / Voucher Request', documentNumber: oldRecord.documentNumber, intentText: 'Review the new version.', previewPath: '/new-preview', holds: [] });
      return jsonResponse({ code: 'NOT_FOUND', error: 'Unexpected request' }, 404);
    });
    renderCase();
    const action = await screen.findByRole('button', { name: 'Update draft date and review' });
    const lifecycle = screen.getByRole('group', { name: 'J5 signing and delivery' });
    expect(within(lifecycle).getByRole('button', { name: 'Review for signature' })).toBeDisabled();
    expect(within(lifecycle).getByRole('button', { name: 'Review for signature' })).toHaveAccessibleDescription(staleMessage);
    fireEvent.click(action);
    const editor = await screen.findByRole('region', { name: 'J5 draft' });
    expect(within(editor).getByRole('heading', { name: 'J5 draft' })).toHaveFocus();
    expect(calls.filter((call) => call.method === 'PUT' || call.url.endsWith('/freeze') || call.url.endsWith('/sign'))).toHaveLength(0);
    const save = await within(editor).findByRole('button', { name: 'Save updated draft' });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() => expect(updated).toBe(true));
    expect(calls.find((call) => call.method === 'PUT')?.body).toMatchObject({ expectedVersionHash: HASH_A });
    await waitFor(() => expect(within(lifecycle).getByRole('button', { name: 'Review for signature' })).toBeEnabled());
    expect(within(lifecycle).getByRole('button', { name: 'Sign J5' })).toHaveAccessibleDescription('Review this exact version for signature first.');
    fireEvent.click(within(lifecycle).getByRole('button', { name: 'Review for signature' }));
    expect(await within(lifecycle).findByText('Review the new version.')).toBeInTheDocument();
    expect(calls.find((call) => call.url.endsWith('/freeze'))?.body).toMatchObject({ versionHash: newHash });
    expect(calls.some((call) => call.url.endsWith('/sign'))).toBe(false);
  });

  it.each(['j5', 'j6'] as const)('retains optimistic concurrency when refreshing an overnight %s draft', async (stage) => {
    const record = j5Draft();
    const summary = j5DraftSummary({ gates: openGates() });
    const dateCode = stage === 'j5' ? 'J5_ISSUE_DATE_NOT_TODAY' as const : 'J6_ISSUE_DATE_NOT_TODAY' as const;
    const blocker = { code: dateCode, message: 'Save this draft again today before signing.', hardHold: false };
    if (stage === 'j5') summary.j5 = { ...summary.j5, current: record, canSign: false, blockers: [blocker] };
    else summary.j6 = { ...summary.j6, current: record, canSign: false, blockers: [blocker] };
    const dto: DraftReviewDto = { ...validReview(), stage, current: record, versionHashIfSaved: 'b'.repeat(64) };
    if (stage === 'j6') {
      dto.fields['finance.name'] = field('Finance contact', 'draft');
      dto.fields['finance.email'] = field('finance@example.test', 'draft');
    }
    const calls = mockRoutes((call) => {
      if (call.url === `${BASE}/cases`) return jsonResponse({ cases: [caseItem] });
      if (call.url === CASE) return jsonResponse(summary);
      if (call.url.endsWith('/draft/review')) return jsonResponse(dto);
      if (call.method === 'PUT') return jsonResponse({ code: 'DRAFT_CONFLICT', error: 'Someone else saved this draft. Reload it before saving again.' }, 409);
      return jsonResponse({ code: 'NOT_FOUND', error: 'Unexpected request' }, 404);
    });
    renderCase();
    fireEvent.click(await screen.findByRole('button', { name: 'Update draft date and review' }));
    const editor = await screen.findByRole('region', { name: `${stage.toUpperCase()} draft` });
    const save = within(editor).getByRole('button', { name: 'Save updated draft' });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    expect(await within(editor).findByRole('alert')).toHaveTextContent('Someone else saved this draft');
    expect(within(editor).getByRole('button', { name: 'Reload the draft' })).toBeEnabled();
    expect(calls.find((call) => call.method === 'PUT')?.body).toMatchObject({ expectedVersionHash: HASH_A });
    expect(calls.some((call) => call.url.endsWith('/freeze') || call.url.endsWith('/sign'))).toBe(false);
    expect(summary[stage].current?.versionHash).toBe(HASH_A);
  });

  it.each(['signed', 'sent'] as const)('never offers a date refresh for a %s document', async (status) => {
    const summary = j5DraftSummary();
    summary.j5 = { ...summary.j5, current: j5Draft({ status }), blockers: [{ code: 'J5_ISSUE_DATE_NOT_TODAY', message: 'Historical date.', hardHold: false }] };
    mockRoutes((call) => call.url === `${BASE}/cases` ? jsonResponse({ cases: [caseItem] }) : jsonResponse(summary));
    renderCase();
    await screen.findByRole('region', { name: 'Release gates' });
    expect(screen.queryByRole('button', { name: 'Update draft date and review' })).not.toBeInTheDocument();
  });

  it('J5 editor: live review per field, free-text counselor, save only a complete draft, then preview', async () => {
    const saved: DraftSaveDto = { created: true, record: j5Draft(), versionHash: HASH_A, holds: [] };
    let summary = emptyCaseSummary();
    const calls = mockRoutes((c) => {
      if (c.url === `${BASE}/cases`) return jsonResponse({ cases: [caseItem] });
      if (c.url === CASE) return jsonResponse(summary);
      if (c.url === `${CASE}/j5/draft/review`) {
        const b = c.body as { boardName?: string; counselor?: { email?: string; phone?: string } };
        const email = b.counselor?.email ?? 'assigned.counselor@example.test';
        const emailError = email && !email.includes('@') ? { code: 'EMAIL_INVALID' as const, message: 'Enter a valid email address.' } : null;
        const board = b.boardName ?? '';
        const phone = b.counselor?.phone ?? '';
        const dto = reviewDto({
          fields: {
            ...reviewDto().fields,
            minimumRequirements: field('Memory: 8 GB RAM', 'draft'),
            boardName: field(board || null, board ? 'draft' : 'none', board ? null : { code: 'FIELD_REQUIRED', message: 'This field is required.' }),
            'counselor.email': field(email, 'draft', emailError),
            'counselor.phone': field(phone || null, phone ? 'draft' : 'none', phone ? null : { code: 'FIELD_REQUIRED', message: 'This field is required.' }),
          },
        });
        dto.complete = Boolean(board && phone && !emailError);
        return jsonResponse(dto);
      }
      if (c.url === `${CASE}/j5/draft` && c.method === 'PUT') {
        summary = j5DraftSummary();
        return jsonResponse(saved, 201);
      }
      return jsonResponse({ code: 'NOT_FOUND', error: 'This item was not found.' }, 404);
    });
    renderCase();

    const editor = await openEditor();
    const counselorName = await within(editor).findByLabelText('Counselor name');
    expect(calls.find((c) => c.url.endsWith('/j5/draft/review'))?.body).toEqual({});
    expect(counselorName).toHaveValue('Assigned Counselor');
    expect(within(editor).getByText(/From the assigned counselor; you can change it/)).toBeInTheDocument();
    const save = within(editor).getByRole('button', { name: 'Save draft' });
    expect(save).toBeDisabled();

    fireEvent.change(within(editor).getByLabelText('Minimum requirements'), { target: { value: 'Memory: 16 GB RAM' } });
    // Any counselor can be entered, and the server checks each field as it changes.
    fireEvent.change(counselorName, { target: { value: 'Custom Counselor' } });
    fireEvent.change(within(editor).getByLabelText('Counselor email'), { target: { value: 'not-an-email' } });
    fireEvent.blur(within(editor).getByLabelText('Counselor email'));
    expect(await within(editor).findByText('Enter a valid email address.')).toBeInTheDocument();
    expect(within(editor).getByLabelText('Counselor email')).toHaveAttribute('aria-invalid', 'true');

    fireEvent.change(within(editor).getByLabelText('Counselor email'), { target: { value: 'custom.counselor@example.test' } });
    fireEvent.change(within(editor).getByLabelText('Counselor phone'), { target: { value: '(512) 555-0199' } });
    fireEvent.change(within(editor).getByLabelText('Workforce Solutions board'), { target: { value: 'Workforce Solutions Synthetic Area' } });
    await waitFor(() => expect(within(editor).getByRole('button', { name: 'Save draft' })).toBeEnabled());
    const lastReview = calls.filter((c) => c.url.endsWith('/j5/draft/review')).at(-1)!;
    expect(lastReview.body).toMatchObject({ boardName: 'Workforce Solutions Synthetic Area', counselor: { name: 'Custom Counselor', email: 'custom.counselor@example.test', phone: '(512) 555-0199' } });

    fireEvent.click(within(editor).getByRole('button', { name: 'Save draft' }));
    const link = await within(editor).findByRole('link', { name: 'Open DRAFT PDF' });
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.url).toBe(`${CASE}/j5/draft`);
    expect(put.body).toEqual({
      boardName: 'Workforce Solutions Synthetic Area',
      minimumRequirements: 'Memory: 16 GB RAM',
      student: { name: 'Sam Student', email: 'sam.student@example.test' },
      counselor: { name: 'Custom Counselor', email: 'custom.counselor@example.test', phone: '(512) 555-0199' },
      expectedVersionHash: null,
    });
    expect(link).toHaveAttribute('href', `${CASE}/j5/draft/preview?recordId=${j5Draft().recordId}&versionHash=${HASH_A}`);
    // The summary is reloaded after the save.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit J5 Quote/Bid Letter/Voucher Request draft' })).toBeInTheDocument());
  });

  it('J5 editor: shows the fields of a 422 DRAFT_INCOMPLETE and saves nothing locally', async () => {
    mockRoutes((c) => {
      if (c.url === `${BASE}/cases`) return jsonResponse({ cases: [caseItem] });
      if (c.url === CASE) return jsonResponse(emptyCaseSummary());
      if (c.url.endsWith('/j5/draft/review')) return jsonResponse(reviewDto({ complete: true, fields: { ...reviewDto().fields, boardName: field('Board', 'draft'), 'counselor.phone': field('555', 'draft') } }));
      if (c.method === 'PUT')
        return jsonResponse(
          {
            code: 'DRAFT_INCOMPLETE',
            error: 'Complete the highlighted fields and the steps listed before saving this draft. Nothing was saved.',
            fields: { 'counselor.phone': { code: 'TEXT_NOT_PRINTABLE', message: 'The counselor phone contains characters the document cannot print.' } },
            blockers: [{ code: 'J5_READINESS_MISSING', message: 'Record the J5 readiness attestation (with the confirmed class start date) first.', hardHold: false }],
          },
          422,
        );
      return jsonResponse({ code: 'NOT_FOUND', error: 'x' }, 404);
    });
    renderCase();
    const editor = await openEditor();
    await waitFor(() => expect(within(editor).getByRole('button', { name: 'Save draft' })).toBeEnabled());
    fireEvent.click(within(editor).getByRole('button', { name: 'Save draft' }));
    expect(await within(editor).findByText('The counselor phone contains characters the document cannot print.')).toBeInTheDocument();
    expect(within(editor).getByRole('alert')).toHaveTextContent('Nothing was saved.');
    expect(within(editor).getAllByText(/Record the J5 readiness attestation/).length).toBeGreaterThan(0);
    expect(within(editor).queryByRole('link', { name: 'Open DRAFT PDF' })).toBeNull();
  });

  it('J6 editor: finance and board are free text, and an empty counselor starts from the J5', async () => {
    const summary = j5DraftSummary();
    const calls = mockRoutes((c) => {
      if (c.url === `${BASE}/cases`) return jsonResponse({ cases: [caseItem] });
      if (c.url === CASE) return jsonResponse(summary);
      if (c.url.endsWith('/j6/draft/review'))
        return jsonResponse(
          reviewDto({
            stage: 'j6',
            fields: {
              ...reviewDto().fields,
              'counselor.name': field(null, 'none'),
              'counselor.email': field(null, 'none'),
              'finance.name': field(null, 'none'),
              'finance.email': field(null, 'none'),
              boardInvoiceArtifactId: field(null, 'none'),
            },
          }),
        );
      return jsonResponse({ code: 'NOT_FOUND', error: 'x' }, 404);
    });
    renderCase();
    const editor = await openEditor('j6');
    expect(await within(editor).findByLabelText('Counselor name')).toHaveValue('Casey Counselor');
    expect(within(editor).queryByLabelText(/Minimum requirements/)).toBeNull();
    expect(within(editor).getByLabelText('Counselor phone')).toHaveValue('(512) 555-0100');
    expect(within(editor).getAllByText(/Started from the J5 quote; you can change it/)).toHaveLength(3);
    fireEvent.change(within(editor).getByLabelText('Board finance contact name'), { target: { value: 'Finance Person' } });
    fireEvent.change(within(editor).getByLabelText('Board finance contact email'), { target: { value: 'finance.person@example.test' } });
    await waitFor(() =>
      expect(calls.filter((c) => c.url.endsWith('/j6/draft/review')).at(-1)?.body).toMatchObject({
        counselor: { name: 'Casey Counselor', phone: '(512) 555-0100' },
        finance: { name: 'Finance Person', email: 'finance.person@example.test' },
        boardInvoiceArtifactId: null,
      }),
    );
  });
});
