'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { KitEmptyState } from '@/components/portal/kit';
import {
  canonicalizeBoardName,
  DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY,
  EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY,
  extractDirectoryFromCaseSummary,
  mergeBillingDirectory,
  readStoredBillingDirectory,
  writeStoredBillingDirectory,
  type BillingBoardCounselorDirectory,
  type BillingCounselorEntry,
} from '@/lib/billing/twoStage/boardCounselorDirectory';
import { GATE_CODES, type BillingStage, type CaseListItemDto, type CaseSummaryDto, type ErrorCode } from '@/lib/billing/twoStage/dto';
import { classEndDate } from '@/lib/billing/twoStage/dates';
import TwoStageBillingWorkbench from './TwoStageBillingWorkbench';
import TwoStageStageEditor from './TwoStageStageEditor';
import TwoStageQuickPreview from './TwoStageQuickPreview';
import { ClassStartedPanel, FailureNotice, J5ReadinessPanel, PaymentPanel, SignerTaskAction, signatureSlotStage, StageLifecycle, VoucherPanel, type PanelContext } from './TwoStageStagePanels';
import { twoStageApi, type ApiFailure } from './twoStageClient';
import styles from './TwoStageBillingWorkbench.module.css';

export type EnrolledProgram = {
  slug: string;
  title: string;
  /** Source-backed billing capability, computed on the server. */
  billingTerms: { available: boolean; reason: string | null };
};

type TwoStageBillingCaseProps = {
  memberId: string;
  organizationId?: string;
  memberName: string;
  memberEmail: string | null;
  counselor: { name: string; email: string } | null;
  /** The member's enrolled program (primary enrollment first), used to open a case. */
  enrolledPrograms: readonly EnrolledProgram[];
  /** Seeded + historical Workforce Solutions boards and counselors for quick-select and auto-populate. */
  boardCounselorDirectory?: BillingBoardCounselorDirectory;
};

type State =
  | { phase: 'loading' }
  /** A release gate (for example MIGRATION_NOT_APPLIED) or an access refusal: nothing can be prepared here. */
  | { phase: 'unavailable'; failure: ApiFailure }
  | { phase: 'error'; failure: ApiFailure }
  | { phase: 'no_case'; cases: CaseListItemDto[] }
  | { phase: 'ready'; cases: CaseListItemDto[]; caseId: string; summary: CaseSummaryDto };

const GATE_CODE_SET: ReadonlySet<ErrorCode> = new Set(GATE_CODES);
/** Answers that mean "not available to this viewer here", not "try again". */
const UNAVAILABLE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['ADMIN_REQUIRED', 'PROVIDER_ORG_ONLY', 'MEMBER_NOT_FOUND']);

function isUnavailable(failure: ApiFailure): boolean {
  const code = failure.body?.code;
  return Boolean(code && (GATE_CODE_SET.has(code) || UNAVAILABLE_CODES.has(code)));
}

function pickCase(cases: readonly CaseListItemDto[], programs: readonly EnrolledProgram[], preferred: string | null): CaseListItemDto | null {
  if (preferred) {
    const match = cases.find((c) => c.id === preferred);
    if (match) return match;
  }
  for (const p of programs) {
    const match = cases.find((c) => c.programSlug === p.slug);
    if (match) return match;
  }
  return cases[0] ?? null;
}

/**
 * Client container for the two-stage J5/J6 page: lists or opens the
 * member's case, loads the authoritative summary (`CaseSummaryDto`) and wires
 * the workbench to the M3 routes. It holds no authority of its own: every
 * button sends a request and the server's answer is what is shown. Programs
 * without approved billing terms show their reason before case creation;
 * unsigned document previews remain available outside that gate.
 */
export default function TwoStageBillingCase(props: TwoStageBillingCaseProps) {
  const [previewCase, setPreviewCase] = useState<{ memberId: string; caseId: string } | null>(null);
  const selectPreviewCase = useCallback((caseId: string | null) => {
    setPreviewCase(caseId ? { memberId: props.memberId, caseId } : null);
  }, [props.memberId]);
  return <>
    <TwoStageQuickPreview memberId={props.memberId} caseId={previewCase?.memberId === props.memberId ? previewCase.caseId : undefined} />
    <TwoStageBillingCaseDetails {...props} onCaseSelected={selectPreviewCase} />
  </>;
}

function TwoStageBillingCaseDetails({
  memberId,
  organizationId,
  memberName,
  memberEmail,
  counselor,
  enrolledPrograms,
  boardCounselorDirectory = DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY,
  onCaseSelected,
}: TwoStageBillingCaseProps & { onCaseSelected: (caseId: string | null) => void }) {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [storedDirectory, setStoredDirectory] = useState<BillingBoardCounselorDirectory>(() =>
    readStoredBillingDirectory(organizationId),
  );
  const [editing, setEditing] = useState<BillingStage | null>(null);
  const [opening, setOpening] = useState(false);
  const [openFailure, setOpenFailure] = useState<ApiFailure | null>(null);
  const [reviewRevision, setReviewRevision] = useState(0);
  const [loadedReviewRevision, setLoadedReviewRevision] = useState(0);
  const [programSlug, setProgramSlug] = useState(enrolledPrograms[0]?.slug ?? '');
  const selectedProgram = enrolledPrograms.find((program) => program.slug === programSlug);
  const selected = useRef<string | null>(null);
  const loadSeq = useRef(0);

  useEffect(() => {
    setStoredDirectory(readStoredBillingDirectory(organizationId));
  }, [organizationId]);

  const caseDirectory = useMemo(
    () => (state.phase === 'ready' ? extractDirectoryFromCaseSummary(state.summary) : EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY),
    [state],
  );
  const directory = useMemo(
    () =>
      mergeBillingDirectory(
        mergeBillingDirectory(
          mergeBillingDirectory(DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY, boardCounselorDirectory),
          caseDirectory,
        ),
        storedDirectory,
      ),
    [boardCounselorDirectory, caseDirectory, storedDirectory],
  );

  const rememberEntry = useCallback(
    (entry: { boardName?: string; counselor?: Partial<BillingCounselorEntry> }) => {
      const boardName = canonicalizeBoardName(entry.boardName ?? entry.counselor?.boardName ?? '');
      const counselorEntry = entry.counselor
        ? {
            boardName: canonicalizeBoardName(entry.counselor.boardName ?? boardName),
            name: entry.counselor.name ?? '',
            email: entry.counselor.email ?? '',
            phone: entry.counselor.phone ?? '',
          }
        : undefined;
      const additions = {
        boards: boardName ? [boardName] : [],
        counselors:
          counselorEntry && (counselorEntry.name.trim() || counselorEntry.email.trim()) ? [counselorEntry] : [],
      };
      setStoredDirectory((prev) => {
        const next = mergeBillingDirectory(prev, additions);
        writeStoredBillingDirectory(next, organizationId);
        return next;
      });
    },
    [organizationId],
  );

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const id = ++loadSeq.current;
      // Evidence actions invalidate an open editor immediately, before the
      // refreshed summary arrives. Its typed fields remain owned by the editor.
      setReviewRevision(id);
      const listed = await twoStageApi.listCases(memberId, signal);
      if (id !== loadSeq.current) return;
      if (!listed.ok) {
        onCaseSelected(null);
        setState(isUnavailable(listed) ? { phase: 'unavailable', failure: listed } : { phase: 'error', failure: listed });
        return;
      }
      const cases = listed.data.cases;
      const chosen = pickCase(cases, enrolledPrograms, selected.current);
      if (!chosen) {
        onCaseSelected(null);
        setState({ phase: 'no_case', cases });
        return;
      }
      const summary = await twoStageApi.getCase(memberId, chosen.id, signal);
      if (id !== loadSeq.current) return;
      if (!summary.ok) {
        onCaseSelected(null);
        setState(isUnavailable(summary) ? { phase: 'unavailable', failure: summary } : { phase: 'error', failure: summary });
        return;
      }
      selected.current = chosen.id;
      onCaseSelected(chosen.id);
      setLoadedReviewRevision(id);
      setState({ phase: 'ready', cases, caseId: chosen.id, summary: summary.data });
    },
    [memberId, enrolledPrograms, onCaseSelected],
  );

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch(() => undefined); // an aborted read on unmount
    return () => controller.abort();
  }, [load]);

  const refresh = useCallback(() => {
    void load().catch(() => undefined);
  }, [load]);

  const openCase = async () => {
    if (!selectedProgram?.billingTerms.available || opening) return;
    setOpening(true);
    setOpenFailure(null);
    const result = await twoStageApi.openCase(memberId, { programSlug });
    setOpening(false);
    if (!result.ok) {
      setOpenFailure(result);
      if (result.body?.code === 'CASE_EXISTS' || result.uncertain) refresh();
      return;
    }
    selected.current = result.data.case.id;
    refresh();
  };

  const shell = { memberId, memberName, memberEmail, counselor };

  if (state.phase === 'loading') {
    return (
      <div aria-busy="true">
        <p className={styles.muted}>Loading the billing case…</p>
        <TwoStageBillingWorkbench {...shell} unavailableReason="Loading the billing case…" />
      </div>
    );
  }

  if (state.phase === 'unavailable' || state.phase === 'error') {
    const unavailable = state.phase === 'unavailable';
    const notEnabled = state.failure.body?.code === 'MIGRATION_NOT_APPLIED';
    return (
      <div>
        <KitEmptyState
          framed
          headingAs="h2"
          kind="unavailable"
          tone={unavailable ? 'warn' : 'danger'}
          title={notEnabled ? 'J5/J6 billing isn’t enabled here yet' : unavailable ? 'J5/J6 billing isn’t available here' : 'The billing case could not be loaded'}
          description={state.failure.message}
          primaryAction={unavailable ? undefined : { label: 'Reload', onClick: refresh }}
          data-code={state.failure.body?.code}
          className={styles.stateBox}
        />
        <TwoStageBillingWorkbench {...shell} unavailableReason={state.failure.message} />
      </div>
    );
  }

  if (state.phase === 'no_case') {
    const noProgram = enrolledPrograms.length === 0;
    const syllabusReady = Boolean(selectedProgram?.billingTerms.available);
    const counselorOnFile = Boolean(counselor?.name || counselor?.email);
    // Confirmed class start is recorded after the case opens (J5 readiness
    // attestation). Surface it as a planned step so staff know the sequence.
    const preflightItems = [
      {
        key: 'syllabus',
        ready: syllabusReady,
        label: '160h/200h approved syllabus on file',
        detail: syllabusReady
          ? (selectedProgram?.title ?? 'Approved billing terms available')
          : (selectedProgram?.billingTerms.reason ?? 'Approved billing terms unavailable for this program'),
      },
      {
        key: 'counselor',
        ready: counselorOnFile,
        label: 'Counselor contact on file',
        detail: counselorOnFile
          ? [counselor?.name, counselor?.email].filter(Boolean).join(' · ')
          : 'Assign a counselor before locking the packet',
      },
      {
        key: 'startDate',
        ready: false,
        label: 'Confirmed start date',
        detail: 'Recorded after opening the case (J5 readiness attestation)',
      },
    ] as const;
    return (
      <div>
        <section className={styles.openCase} aria-labelledby="billing-open-case-heading">
          <h2 className={styles.introTitle} id="billing-open-case-heading">
            No J5/J6 billing case yet
          </h2>
          {noProgram ? (
            <p className={styles.introText}>This member has no program enrollment on file. Assign the program first; the billing case follows the enrolled program.{' '}
              <Link href={`/admin/members/${memberId}?tab=program`}>Review program assignment</Link>
            </p>
          ) : (
            <>
              <p className={styles.introText}>A case holds both documents for one program. Opening it records who opened it; it does not create, sign or send a document.</p>
              {enrolledPrograms.length > 1 ? (
                <div className={styles.field}>
                  <label htmlFor="billing-open-program" className={styles.fieldLabel}>
                    Program
                  </label>
                  <select id="billing-open-program" className={styles.control} value={programSlug} onChange={(e) => setProgramSlug(e.target.value)}>
                    {enrolledPrograms.map((p) => (
                      <option key={p.slug} value={p.slug}>
                        {p.title}{p.billingTerms.available ? '' : ' — approved billing terms unavailable'}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
            </>
          )}
          <div
            className={styles.preflight}
            data-testid="j5-j6-preflight"
            aria-labelledby="billing-preflight-heading"
          >
            <p className={styles.sectionLabel} id="billing-preflight-heading">
              J5/J6 pre-flight checklist
            </p>
            <ul className={styles.checkList}>
              {preflightItems.map((item) => (
                <li
                  key={item.key}
                  className={styles.checkRow}
                  data-status={item.ready ? 'verified' : 'unchecked'}
                  data-preflight={item.key}
                >
                  <span className={styles.checkLabel}>{item.label}</span>
                  <span className={item.ready ? styles.verified : styles.unverified}>
                    {item.ready ? 'Ready' : 'Needed'}
                  </span>
                </li>
              ))}
            </ul>
            <p className={styles.reason} style={{ margin: 0 }}>
              {preflightItems.map((item) => (
                <span key={item.key} style={{ display: 'block' }}>
                  {item.ready ? '✓' : '○'} {item.detail}
                </span>
              ))}
            </p>
          </div>
          <div className={styles.actionRow}>
            <button type="button" className={styles.primaryButton} disabled={!selectedProgram?.billingTerms.available || opening} aria-describedby="billing-open-reason" onClick={() => void openCase()}>
              {opening ? 'Opening…' : `Open billing case${enrolledPrograms.length === 1 ? ` for ${enrolledPrograms[0].title}` : ''}`}
            </button>
            <p id="billing-open-reason" className={styles.reason} role="status">
              {noProgram ? 'No enrolled program on file.' : !selectedProgram?.billingTerms.available
                ? `${selectedProgram?.billingTerms.reason ?? 'Approved billing terms are unavailable for this program.'} Ask the program owner to confirm its approved syllabus before opening a billing case. Unsigned previews remain available above.`
                : 'The server checks the program’s approved class and hours.'}
            </p>
          </div>
          <FailureNotice failure={openFailure} />
        </section>
        <TwoStageBillingWorkbench {...shell} unavailableReason="Open the billing case first." />
      </div>
    );
  }

  const { summary, caseId, cases } = state;
  const ctx: PanelContext = { memberId, caseId, gates: summary.gates, onChanged: refresh };
  const signatureStage = signatureSlotStage(summary);
  const editor = (stage: BillingStage) =>
    editing === stage ? (
      <TwoStageStageEditor
        memberId={memberId}
        caseId={caseId}
        stage={stage}
        classFacts={{
          name: summary.case.className,
          description: stage === 'j5' ? summary.case.classDescription : null,
          hours: summary.case.contactHours,
          start: stage === 'j5' ? summary.j5.readinessAttestation?.confirmedClassStartDate ?? null : summary.j6.classStarted?.classStartDate ?? null,
          end: stage === 'j5'
            ? summary.j5.readinessAttestation?.confirmedClassStartDate
              ? classEndDate(summary.j5.readinessAttestation.confirmedClassStartDate) : null
            : summary.j6.classStarted?.classEndDate ?? null,
        }}
        j5Current={stage === 'j6' ? summary.j5.current : null}
        j5RequestedBy={stage === 'j5' ? summary.j5.readinessAttestation?.counselorRequest.requestedBy ?? null : null}
        directory={directory}
        onRememberEntry={rememberEntry}
        boardInvoices={summary.j6.boardInvoice ? [summary.j6.boardInvoice] : []}
        canSaveDraft={summary[stage].canSaveDraft}
        refreshIssueDate={summary[stage].current?.status === 'draft' && summary[stage].blockers.some((blocker) => blocker.code === (stage === 'j5' ? 'J5_ISSUE_DATE_NOT_TODAY' : 'J6_ISSUE_DATE_NOT_TODAY'))}
        reviewRevision={reviewRevision}
        summaryRefreshing={reviewRevision !== loadedReviewRevision}
        onSaved={refresh}
        onClose={() => setEditing(null)}
      />
    ) : null;

  return (
    <div>
      {cases.length > 1 ? (
        <div className={styles.field}>
          <label htmlFor="billing-case-select" className={styles.fieldLabel}>
            Billing case
          </label>
          <select
            id="billing-case-select"
            className={styles.control}
            value={caseId}
            onChange={(e) => {
              selected.current = e.target.value;
              setEditing(null);
              refresh();
            }}
          >
            {cases.map((c) => (
              <option key={c.id} value={c.id}>
                {c.className ?? c.programSlug} (opened {c.createdAt.slice(0, 10)})
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <TwoStageBillingWorkbench
        {...shell}
        caseInfo={summary.case}
        gates={summary.gates}
        viewer={summary.viewer}
        readinessByStage={summary.readinessByStage}
        readinessWaitingOn={summary.readinessWaitingOn}
        waitingOnDesignatedSigner={summary.waitingOnDesignatedSigner}
        j5={summary.j5}
        j6={summary.j6}
        onPrepareJ5={() => setEditing('j5')}
        onPrepareJ6={() => setEditing('j6')}
        renderSignerTaskAction={(task) => <SignerTaskAction ctx={ctx} task={task} caseInfo={summary.case} quote={summary.j5Quote} directory={directory} />}
        stageContent={{
          j5: (
            <>
              {editor('j5')}
              <J5ReadinessPanel ctx={ctx} attestation={summary.j5.readinessAttestation} directory={directory} />
              <StageLifecycle ctx={ctx} stage="j5" view={summary.j5} viewer={summary.viewer} signature={summary.signature} showSignatureSlot={signatureStage === 'j5'} onRefreshDraftDate={() => setEditing('j5')} />
            </>
          ),
          j6: (
            <>
              {editor('j6')}
              <VoucherPanel ctx={ctx} voucher={summary.j6.voucher} />
              <ClassStartedPanel ctx={ctx} classStarted={summary.j6.classStarted} plannedStart={summary.j5Quote?.classStartDate ?? null} />
              <StageLifecycle ctx={ctx} stage="j6" view={summary.j6} viewer={summary.viewer} signature={summary.signature} showSignatureSlot={signatureStage === 'j6'} onRefreshDraftDate={() => setEditing('j6')} />
              <PaymentPanel ctx={ctx} payment={summary.payment} />
            </>
          ),
        }}
      />
    </div>
  );
}
