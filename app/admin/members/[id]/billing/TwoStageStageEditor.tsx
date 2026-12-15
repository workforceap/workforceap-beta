'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StatusTag, useAnnounce } from '@/components/portal/kit';
import {
  DRAFT_FIELDS,
  type ArtifactView,
  type BillingStage,
  type Blocker,
  type DraftFieldSource,
  type DraftField,
  type DraftFieldError,
  type StageDraftPatch,
  type DraftReviewDto,
  type DraftSaveDto,
  type StageVersionView,
} from '@/lib/billing/twoStage/dto';
import {
  canonicalizeBoardName,
  counselorsForBoard,
  DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY,
  EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY,
  findMatchingCounselor,
  mergeBillingDirectory,
  type BillingBoardCounselorDirectory,
  type BillingCounselorEntry,
} from '@/lib/billing/twoStage/boardCounselorDirectory';
import { TUITION_AND_FEES_CENTS, TUITION_AND_FEES_LABEL } from '@/lib/billing/twoStage/constants';
import { formatUsdCents } from '@/lib/billing/twoStage/lineItem';
import { MINIMUM_REQUIREMENTS_MAX_LINES, MINIMUM_REQUIREMENTS_MAX_LINE_LENGTH, STANDARD_MINIMUM_REQUIREMENTS_TEXT } from '@/lib/billing/twoStage/minimumRequirements';
import { formatBillingPhone } from '@/lib/billing/twoStage/phone';
import { twoStageApi, draftPreviewPath, type ApiFailure } from './twoStageClient';
import { CONTACT_SOURCE_LABELS, shortHash } from './twoStagePresentation';
import styles from './TwoStageBillingWorkbench.module.css';

type Values = Partial<Record<DraftField, string>>;

const FIELD_LABELS: Readonly<Record<DraftField, string>> = {
  boardName: 'Workforce Solutions board',
  minimumRequirements: 'Minimum requirements',
  'student.name': 'Student name',
  'student.email': 'Student email',
  'counselor.name': 'Counselor name',
  'counselor.email': 'Counselor email',
  'counselor.phone': 'Counselor phone',
  'finance.name': 'Board finance contact name',
  'finance.email': 'Board finance contact email',
  boardInvoiceArtifactId: 'Board invoice (optional)',
};

const FIELD_HINTS: Readonly<Partial<Record<DraftField, string>>> = {
  minimumRequirements: `One requirement per line, up to ${MINIMUM_REQUIREMENTS_MAX_LINES} lines of ${MINIMUM_REQUIREMENTS_MAX_LINE_LENGTH} characters each. The list must fit on one page.`,
  boardName: 'The board that issues the voucher, for example “Workforce Solutions Capital Area”.',
  'counselor.name': 'Any counselor can be entered; it does not have to be the assigned one.',
  'counselor.phone': 'Printed with the counselor’s name and email. US format: (512) 555-0123. International numbers and extensions are kept.',
};

const INPUT_TYPES: Readonly<Partial<Record<DraftField, 'email' | 'tel' | 'text'>>> = {
  'student.email': 'email',
  'counselor.email': 'email',
  'finance.email': 'email',
  'counselor.phone': 'tel',
};

const REVIEW_DEBOUNCE_MS = 350;

function counselorOptionValue(entry: BillingCounselorEntry, all: readonly BillingCounselorEntry[]): string {
  const primary = (entry.email || entry.name).trim();
  if (!primary) return '';
  const duplicateCount = all.filter((c) => (c.email || c.name).trim().toLowerCase() === primary.toLowerCase()).length;
  return duplicateCount > 1 ? `${canonicalizeBoardName(entry.boardName)}::${primary}` : primary;
}

function formatCounselorOptionLabel(entry: BillingCounselorEntry): string {
  const suffix = [entry.boardName || null, entry.phone || null].filter(Boolean).join(' · ');
  return suffix ? `${entry.name} — ${suffix}` : entry.name;
}

function groupCounselorsByBoard(entries: readonly BillingCounselorEntry[]): Array<{ label: string; entries: BillingCounselorEntry[] }> {
  const groups = new Map<string, BillingCounselorEntry[]>();
  for (const entry of entries) {
    const label = entry.boardName || 'Other counselors';
    const existing = groups.get(label);
    if (existing) existing.push(entry);
    else groups.set(label, [entry]);
  }
  return [...groups.entries()].map(([label, list]) => ({ label, entries: list }));
}

function toPatch(stage: BillingStage, fields: readonly DraftField[], values: Values): StageDraftPatch {
  const v = (f: DraftField) => values[f] ?? '';
  const patch: StageDraftPatch = {
    boardName: v('boardName'),
    student: { name: v('student.name'), email: v('student.email') },
    counselor: { name: v('counselor.name'), email: v('counselor.email'), phone: formatBillingPhone(v('counselor.phone')) },
  };
  if (stage === 'j5' && fields.includes('minimumRequirements')) patch.minimumRequirements = v('minimumRequirements');
  if (stage === 'j6') {
    if (fields.includes('finance.name') || fields.includes('finance.email')) patch.finance = { name: v('finance.name'), email: v('finance.email') };
    if (fields.includes('boardInvoiceArtifactId')) patch.boardInvoiceArtifactId = v('boardInvoiceArtifactId') || null;
  }
  return patch;
}

function FieldBlockers({ blockers }: { blockers: readonly Blocker[] }) {
  if (blockers.length === 0) return null;
  return (
    <ul className={styles.blockerList} aria-label="Steps this draft still needs">
      {blockers.map((b, i) => (
        <li key={`${b.code}-${i}`} className={b.hardHold ? styles.blockerHold : styles.blocker} data-code={b.code}>
          {b.hardHold ? (
            <span className={styles.blockerTags}>
              <StatusTag tone="danger">Hold</StatusTag>
            </span>
          ) : null}
          <span className={styles.blockerMessage}>{b.message}</span>
        </li>
      ))}
    </ul>
  );
}

type TwoStageStageEditorProps = {
  memberId: string;
  caseId: string;
  stage: BillingStage;
  /** Read-only source facts. Dates come from the latest stage evidence, not typed draft fields. */
  classFacts: { name: string | null; description: string | null; hours: number | null; start: string | null; end: string | null };
  /** The J5 version for a J6 editor: empty counselor fields start from its recipients. */
  j5Current?: StageVersionView | null;
  /** Counselor name recorded in the J5 readiness attestation (used on initial J5 load when no counselor is set). */
  j5RequestedBy?: string | null;
  /** Seeded + remembered Workforce Solutions boards and counselors for quick-select and auto-populate. */
  directory?: BillingBoardCounselorDirectory;
  /** Captures newly entered boards/counselors into session + localStorage directory state. */
  onRememberEntry?: (entry: { boardName?: string; counselor?: Partial<BillingCounselorEntry> }) => void;
  /** Uploaded board invoices of this case (J6 only). */
  boardInvoices?: readonly ArtifactView[];
  /** False when the stage already has a signed or sent version (the server refuses a save). */
  canSaveDraft: boolean;
  /** An overnight unsigned draft needs an explicit save and a new signature review. */
  refreshIssueDate?: boolean;
  /** Changes when a sibling evidence action refreshes the case summary. */
  reviewRevision?: number;
  /** Never accept a review while the authoritative summary is still loading. */
  summaryRefreshing?: boolean;
  onSaved: (saved: DraftSaveDto) => void;
  onClose: () => void;
};

/**
 * The reviewed draft editor. Every keystroke is checked by
 * `POST …/[stage]/draft/review` (never a write); `PUT …/[stage]/draft`
 * persists only a complete set, with the version hash the editor loaded.
 */
export default function TwoStageStageEditor({
  memberId,
  caseId,
  stage,
  classFacts,
  j5Current,
  j5RequestedBy = null,
  directory = DEFAULT_BILLING_BOARD_COUNSELOR_DIRECTORY,
  onRememberEntry,
  boardInvoices = [],
  canSaveDraft,
  refreshIssueDate = false,
  reviewRevision = 0,
  summaryRefreshing = false,
  onSaved,
  onClose,
}: TwoStageStageEditorProps) {
  const announce = useAnnounce();
  const [values, setValues] = useState<Values>({});
  const [localAdditions, setLocalAdditions] = useState<BillingBoardCounselorDirectory>(EMPTY_BILLING_BOARD_COUNSELOR_DIRECTORY);
  const [rememberNotice, setRememberNotice] = useState<string | null>(null);
  const effectiveDirectory = useMemo(
    () => (onRememberEntry ? directory : mergeBillingDirectory(directory, localAdditions)),
    [directory, localAdditions, onRememberEntry],
  );
  const [initialSources, setInitialSources] = useState<Partial<Record<DraftField, DraftFieldSource>>>({});
  const [review, setReview] = useState<DraftReviewDto | null>(null);
  const [loadError, setLoadError] = useState<ApiFailure | null>(null);
  const [reviewPending, setReviewPending] = useState(false);
  const [reviewedInput, setReviewedInput] = useState<{ values: Values; revision: number } | null>(null);
  const [touched, setTouched] = useState<Partial<Record<DraftField, true>>>({});
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<ApiFailure | null>(null);
  const [serverFieldErrors, setServerFieldErrors] = useState<Partial<Record<DraftField, DraftFieldError>>>({});
  const [saved, setSaved] = useState<DraftSaveDto | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [mockPreview, setMockPreview] = useState<{ url: string; scope: string } | null>(null);
  const [mockPending, setMockPending] = useState(false);
  const [mockError, setMockError] = useState<ApiFailure | null>(null);
  const mockAbort = useRef<AbortController | null>(null);
  const mockSequence = useRef(0);
  const mockUrl = useRef<string | null>(null);
  const scope = `${memberId}/${caseId}/${stage}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const loaded = useRef(false);
  // Read at load only: a summary refresh must not reset what staff are typing.
  const j5CurrentRef = useRef(j5Current);
  j5CurrentRef.current = j5Current;
  const j5RequestedByRef = useRef(j5RequestedBy);
  j5RequestedByRef.current = j5RequestedBy;
  const directoryRef = useRef(effectiveDirectory);
  directoryRef.current = effectiveDirectory;
  const seq = useRef(0);
  const reviewAbort = useRef<AbortController | null>(null);
  const reviewRevisionRef = useRef(reviewRevision);
  reviewRevisionRef.current = reviewRevision;
  const previousReviewRevision = useRef(reviewRevision);
  const openedForDateRefresh = useRef(refreshIssueDate);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (openedForDateRefresh.current) headingRef.current?.focus();
  }, []);

  const releaseMock = useCallback(() => {
    mockSequence.current += 1;
    mockAbort.current?.abort();
    mockAbort.current = null;
    if (mockUrl.current) URL.revokeObjectURL(mockUrl.current);
    mockUrl.current = null;
  }, []);

  const clearMock = useCallback(() => {
    releaseMock();
    setMockPreview(null);
    setMockError(null);
    setMockPending(false);
  }, [releaseMock]);

  const fields = useMemo(() => (review ? DRAFT_FIELDS.filter((f) => f in review.fields && (stage === 'j5' || f !== 'minimumRequirements')) : []), [review, stage]);

  const invalidateReview = useCallback(() => {
    reviewAbort.current?.abort();
    return ++seq.current;
  }, []);

  const runReview = useCallback(
    async (next: Values, fieldList: readonly DraftField[]) => {
      reviewAbort.current?.abort();
      const controller = new AbortController();
      reviewAbort.current = controller;
      const id = ++seq.current;
      setReviewPending(true);
      setLoadError(null);
      let result;
      try {
        result = await twoStageApi.reviewDraft(memberId, caseId, stage, toPatch(stage, fieldList, next), controller.signal);
      } catch {
        if (id !== seq.current || controller.signal.aborted) return;
        setReviewPending(false);
        setLoadError({ ok: false, status: 0, body: null, message: 'The draft could not be checked. Try again before saving.', uncertain: false });
        return;
      }
      if (id !== seq.current || controller.signal.aborted) return;
      setReviewPending(false);
      if (result.ok) {
        setReview(result.data);
        setReviewedInput({ values: next, revision: reviewRevision });
        setLoadError(null);
      } else {
        setLoadError(result);
      }
    },
    [memberId, caseId, stage, reviewRevision],
  );

  // First load: an empty review returns the saved draft's inputs or the prefill.
  const load = useCallback(async () => {
    clearMock();
    reviewAbort.current?.abort();
    const controller = new AbortController();
    reviewAbort.current = controller;
    const id = ++seq.current;
    const revision = reviewRevisionRef.current;
    loaded.current = false;
    // Keep the previous fields visible while reloading (WAP J5 readiness); only
    // drop the stale saved/preview state so no mock PDF reflects the old draft.
    setSaved(null);
    setShowPreview(false);
    setLoadError(null);
    setReviewPending(true);
    setReviewedInput(null);
    let result;
    try {
      result = await twoStageApi.reviewDraft(memberId, caseId, stage, {}, controller.signal);
    } catch {
      if (id !== seq.current || controller.signal.aborted) return;
      setReviewPending(false);
      setLoadError({ ok: false, status: 0, body: null, message: 'The draft could not be checked. Try again before saving.', uncertain: false });
      return;
    }
    if (id !== seq.current || controller.signal.aborted) return;
    if (!result.ok) {
      setReviewPending(false);
      setLoadError(result);
      return;
    }
    const dto = result.data;
    const next: Values = {};
    const sources: Partial<Record<DraftField, DraftFieldSource>> = {};
    for (const f of DRAFT_FIELDS) {
      const field = dto.fields[f];
      if (!field) continue;
      next[f] = f === 'counselor.phone' ? formatBillingPhone(field.value) : field.value ?? '';
      sources[f] = field.source;
    }
    // A J6 starts from the counselor printed on the J5 when nothing else is on file.
    const j5Counselor = stage === 'j6' ? j5CurrentRef.current?.recipients.find((r) => r.role === 'counselor') : undefined;
    if (j5Counselor) {
      const fill: Array<[DraftField, string | null]> = [
        ['counselor.name', j5Counselor.name],
        ['counselor.email', j5Counselor.email],
        ['counselor.phone', j5Counselor.phone],
      ];
      for (const [f, value] of fill) {
        if (value && f in dto.fields && !next[f]) {
          next[f] = f === 'counselor.phone' ? formatBillingPhone(value) : value;
          sources[f] = 'j5';
        }
      }
    }
    const dir = directoryRef.current;
    if (!next['counselor.phone']?.trim()) {
      const match = findMatchingCounselor(dir, {
        email: next['counselor.email'],
        name: next['counselor.name']?.trim() ? next['counselor.name'] : j5RequestedByRef.current,
        boardName: next.boardName,
      });
      if (match) {
        if (!next.boardName?.trim() && match.boardName && 'boardName' in dto.fields) {
          next.boardName = match.boardName;
        }
        if (!next['counselor.name']?.trim() && match.name && 'counselor.name' in dto.fields) {
          next['counselor.name'] = match.name;
        }
        if (!next['counselor.email']?.trim() && match.email && 'counselor.email' in dto.fields) {
          next['counselor.email'] = match.email;
        }
        if (!next['counselor.phone']?.trim() && match.phone && 'counselor.phone' in dto.fields) {
          next['counselor.phone'] = formatBillingPhone(match.phone);
        }
      }
    } else if (!next.boardName?.trim() && 'boardName' in dto.fields) {
      const match = findMatchingCounselor(dir, {
        email: next['counselor.email'],
        name: next['counselor.name'],
      });
      if (match?.boardName) {
        next.boardName = match.boardName;
      }
    }
    setValues(next);
    setInitialSources(sources);
    setReview(dto);
    setReviewedInput({ values: next, revision });
    // The live-review effect checks the loaded values (including any J5 prefill) once.
    loaded.current = true;
  }, [memberId, caseId, stage, clearMock]);

  useEffect(() => {
    void load();
    return () => {
      invalidateReview();
      releaseMock();
    };
  }, [load, invalidateReview, releaseMock]);

  // Recheck current inputs after either typing or an evidence/summary refresh.
  // Invalidate before the debounce so late replies cannot restore an old review.
  useEffect(() => {
    if (previousReviewRevision.current !== reviewRevision) {
      previousReviewRevision.current = reviewRevision;
      setServerFieldErrors({});
      setSaveError((previous) => previous?.body?.code === 'DRAFT_INCOMPLETE' ? null : previous);
    }
    if (!loaded.current || fields.length === 0) return;
    const scheduledSequence = invalidateReview();
    setReviewPending(true);
    if (summaryRefreshing) return;
    const t = setTimeout(() => {
      // An explicit reload supersedes a queued check, even before its values arrive.
      if (loaded.current && seq.current === scheduledSequence) void runReview(values, fields);
    }, REVIEW_DEBOUNCE_MS);
    return () => {
      clearTimeout(t);
      // A later explicit load owns the controller until it replaces the inputs.
      if (loaded.current) invalidateReview();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- recheck inputs/evidence, not each resulting review's recomputed field list
  }, [values, reviewRevision, summaryRefreshing]);

  const setFields = (updates: Partial<Record<DraftField, string>>) => {
    const keys = Object.keys(updates) as DraftField[];
    if (keys.length === 0) return;
    clearMock();
    setRememberNotice(null);
    // Invalidate the old PDF and ignore any older field review after this edit.
    // While an explicit reload is in flight it owns the sequence: typing into the
    // still-visible old fields must not cancel it (its result replaces them).
    if (loaded.current) {
      seq.current += 1;
      reviewAbort.current?.abort();
    }
    setReviewPending(true);
    setValues((prev) => ({ ...prev, ...updates }));
    setServerFieldErrors((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const k of keys) {
        if (k in next) {
          delete next[k];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  };

  const setField = (f: DraftField, value: string) => setFields({ [f]: value });

  const rememberValues = useCallback(
    (rawBoard: string | undefined, rawCounselor: { name?: string; email?: string; phone?: string } | undefined) => {
      const boardName = canonicalizeBoardName(rawBoard ?? '');
      const name = (rawCounselor?.name ?? '').replace(/\s+/gu, ' ').trim();
      const email = (rawCounselor?.email ?? '').trim();
      const phone = formatBillingPhone(rawCounselor?.phone);
      const counselorComplete = Boolean(name && email && email.includes('@') && phone);
      const entry = {
        boardName: boardName || undefined,
        counselor: counselorComplete ? { boardName, name, email, phone } : undefined,
      };
      if (!entry.boardName && !entry.counselor) return;
      if (onRememberEntry) {
        onRememberEntry(entry);
      } else {
        setLocalAdditions((prev) =>
          mergeBillingDirectory(prev, {
            boards: entry.boardName ? [entry.boardName] : [],
            counselors: entry.counselor ? [entry.counselor] : [],
          }),
        );
      }
    },
    [onRememberEntry],
  );

  const expectedVersionHash = saved?.versionHash ?? review?.current?.versionHash ?? null;
  const current = saved?.record ?? review?.current ?? null;

  const previewMock = async () => {
    if (mockPending) return;
    clearMock();
    const controller = new AbortController();
    mockAbort.current = controller;
    const id = ++mockSequence.current;
    setMockPending(true);
    try {
      const result = await twoStageApi.previewDocument(memberId, stage, {
        ...toPatch(stage, fields, values), caseId, previewSource: 'editor',
      }, controller.signal);
      if (id !== mockSequence.current || scope !== scopeRef.current || controller.signal.aborted) return;
      if (result.ok) {
        const url = URL.createObjectURL(result.data);
        mockUrl.current = url;
        setMockPreview({ url, scope });
        announce(`${stage.toUpperCase()} preview ready.`);
      } else {
        setMockError(result);
        if (result.body?.fields) setServerFieldErrors(result.body.fields);
      }
    } catch {
      if (!controller.signal.aborted && id === mockSequence.current && scope === scopeRef.current) {
        setMockError({ ok: false, status: 0, body: null, message: 'The PDF could not be opened. Try again.', uncertain: false });
      }
    } finally {
      if (id === mockSequence.current && scope === scopeRef.current) setMockPending(false);
    }
  };

  const save = async () => {
    clearMock();
    setAttempted(true);
    setSaveError(null);
    setSaving(true);
    const patch = toPatch(stage, fields, values);
    const result = await twoStageApi.saveDraft(memberId, caseId, stage, { ...patch, expectedVersionHash });
    setSaving(false);
    if (result.ok) {
      rememberValues(patch.boardName, patch.counselor);
      setSaved(result.data);
      setServerFieldErrors({});
      announce(`${stage.toUpperCase()} draft saved as version ${result.data.record.version}.`);
      onSaved(result.data);
      void runReview(values, fields);
      return;
    }
    setSaveError(result);
    if (result.body?.fields) setServerFieldErrors(result.body.fields);
  };

  const errorFor = (f: DraftField): DraftFieldError | null => {
    if (serverFieldErrors[f]) return serverFieldErrors[f];
    return touched[f] || attempted ? review?.fields[f]?.error ?? null : null;
  };

  const reviewIsCurrent = reviewedInput?.values === values && reviewedInput.revision === reviewRevision;
  const saveBlocked = !canSaveDraft
    ? 'This stage already has a signed or sent version. Void or supersede it before saving a new draft.'
    : summaryRefreshing
      ? 'Checking the latest case details…'
      : loadError
        ? 'The draft could not be checked. Try again before saving.'
        : reviewPending || !reviewIsCurrent || !review
          ? 'Checking the latest changes…'
          : !review.complete
            ? 'Complete the highlighted fields and the steps listed before saving. Nothing is saved until then.'
            : current && review.versionHashIfSaved === current.versionHash
              ? 'No changes to save.'
              : null;
  const saveBlockers = saveError?.body?.code === 'DRAFT_INCOMPLETE' ? saveError.body.blockers ?? [] : [];
  const reviewBlockers = reviewIsCurrent && !reviewPending && !summaryRefreshing && !loadError ? review?.blockers ?? [] : [];
  const invoiceChoices = boardInvoices.filter((a) => a.kind === 'board_invoice');
  const visibleMock = mockPreview?.scope === scope ? mockPreview : null;
  const nextScore = review?.wapatTotalPct;
  const savedScore = current?.wapatTotalPct;
  const scoreChanged = current && (nextScore ?? null) !== (savedScore ?? null);

  const currentBoardCanonical = canonicalizeBoardName(values.boardName ?? '');
  const selectedSavedBoard =
    effectiveDirectory.boards.find((b) => b.toLowerCase() === currentBoardCanonical.toLowerCase()) ?? '';

  const { matching: matchingCounselors, others: otherCounselors } = useMemo(
    () => counselorsForBoard(effectiveDirectory, currentBoardCanonical),
    [effectiveDirectory, currentBoardCanonical],
  );

  const orderedCounselors = useMemo(
    () => [...matchingCounselors, ...otherCounselors],
    [matchingCounselors, otherCounselors],
  );

  const counselorNameDatalist = useMemo(
    () => Array.from(new Set(orderedCounselors.map((c) => c.name).filter(Boolean))),
    [orderedCounselors],
  );
  const counselorEmailDatalist = useMemo(
    () => Array.from(new Set(orderedCounselors.map((c) => c.email).filter(Boolean))),
    [orderedCounselors],
  );

  const selectedSavedCounselor = useMemo(() => {
    const email = (values['counselor.email'] ?? '').trim().toLowerCase();
    const name = (values['counselor.name'] ?? '').replace(/\s+/gu, ' ').trim().toLowerCase();
    const board = currentBoardCanonical.toLowerCase();
    if (!email && !name) return '';
    const exact =
      effectiveDirectory.counselors.find((c) => {
        const boardOk = !board || !c.boardName || canonicalizeBoardName(c.boardName).toLowerCase() === board;
        if (!boardOk) return false;
        return email && c.email ? c.email.toLowerCase() === email : Boolean(!email && name && c.name.toLowerCase() === name);
      }) ??
      effectiveDirectory.counselors.find((c) =>
        email && c.email ? c.email.toLowerCase() === email : Boolean(!email && name && c.name.toLowerCase() === name),
      );
    return exact ? counselorOptionValue(exact, effectiveDirectory.counselors) : '';
  }, [effectiveDirectory.counselors, values, currentBoardCanonical]);

  const counselorGroups = useMemo(() => {
    if (matchingCounselors.length > 0) {
      const groups: Array<{ label: string; entries: BillingCounselorEntry[] }> = [
        { label: currentBoardCanonical || matchingCounselors[0].boardName || 'Matching board', entries: matchingCounselors },
      ];
      for (const g of groupCounselorsByBoard(otherCounselors)) {
        groups.push({ label: g.label === 'Other counselors' ? g.label : `Other board — ${g.label}`, entries: g.entries });
      }
      return groups;
    }
    return groupCounselorsByBoard(effectiveDirectory.counselors);
  }, [matchingCounselors, otherCounselors, currentBoardCanonical, effectiveDirectory.counselors]);

  const currentCounselorName = (values['counselor.name'] ?? '').replace(/\s+/gu, ' ').trim();
  const currentCounselorEmail = (values['counselor.email'] ?? '').trim();
  const currentCounselorPhone = formatBillingPhone(values['counselor.phone']);

  const boardIsNew =
    Boolean(currentBoardCanonical) &&
    currentBoardCanonical.length <= 100 &&
    !effectiveDirectory.boards.some((b) => b.toLowerCase() === currentBoardCanonical.toLowerCase());

  const counselorIsComplete =
    Boolean(currentCounselorName && currentCounselorEmail && currentCounselorEmail.includes('@') && currentCounselorPhone) &&
    currentCounselorName.length <= 90 &&
    currentCounselorEmail.length <= 254 &&
    currentCounselorPhone.length <= 40;

  const counselorIsSaved =
    counselorIsComplete &&
    effectiveDirectory.counselors.some(
      (c) =>
        canonicalizeBoardName(c.boardName).toLowerCase() === currentBoardCanonical.toLowerCase() &&
        c.name.toLowerCase() === currentCounselorName.toLowerCase() &&
        c.email.toLowerCase() === currentCounselorEmail.toLowerCase() &&
        formatBillingPhone(c.phone) === currentCounselorPhone,
    );

  const canRemember = boardIsNew || (counselorIsComplete && !counselorIsSaved);

  const handleSelectSavedBoard = (rawBoard: string) => {
    if (!rawBoard) return;
    const canonical = canonicalizeBoardName(rawBoard);
    const { matching } = counselorsForBoard(effectiveDirectory, canonical);
    const currentEmail = (values['counselor.email'] ?? '').trim();
    const existingSaved = currentEmail ? findMatchingCounselor(effectiveDirectory, { email: currentEmail }) : null;
    const updates: Partial<Record<DraftField, string>> = { boardName: canonical };

    if (matching.length === 1) {
      const sole = matching[0];
      const belongsToDifferentSaved = Boolean(
        existingSaved &&
          (existingSaved.email.toLowerCase() !== sole.email.toLowerCase() ||
            canonicalizeBoardName(existingSaved.boardName).toLowerCase() !== canonical.toLowerCase()),
      );
      if (!values['counselor.phone']?.trim() || belongsToDifferentSaved) {
        if (sole.name) updates['counselor.name'] = sole.name;
        if (sole.email) updates['counselor.email'] = sole.email;
        if (sole.phone) updates['counselor.phone'] = formatBillingPhone(sole.phone);
      }
    } else if (
      existingSaved?.boardName &&
      canonicalizeBoardName(existingSaved.boardName).toLowerCase() !== canonical.toLowerCase()
    ) {
      updates['counselor.name'] = '';
      updates['counselor.email'] = '';
      updates['counselor.phone'] = '';
    }

    setFields(updates);
  };

  const handleSelectSavedCounselor = (optionVal: string) => {
    if (!optionVal) return;
    const picked =
      effectiveDirectory.counselors.find((c) => counselorOptionValue(c, effectiveDirectory.counselors) === optionVal) ??
      findMatchingCounselor(effectiveDirectory, optionVal);
    if (!picked) return;
    const updates: Partial<Record<DraftField, string>> = {
      'counselor.name': picked.name,
      'counselor.email': picked.email,
      'counselor.phone': formatBillingPhone(picked.phone),
    };
    if (picked.boardName) {
      updates.boardName = canonicalizeBoardName(picked.boardName);
    }
    setFields(updates);
  };

  const handleRememberClick = () => {
    if (!canRemember) return;
    const updates: Partial<Record<DraftField, string>> = {};
    if (currentBoardCanonical && currentBoardCanonical !== (values.boardName ?? '')) {
      updates.boardName = currentBoardCanonical;
    }
    if (currentCounselorPhone && currentCounselorPhone !== (values['counselor.phone'] ?? '')) {
      updates['counselor.phone'] = currentCounselorPhone;
    }
    if (Object.keys(updates).length > 0) setFields(updates);
    rememberValues(values.boardName, {
      name: values['counselor.name'],
      email: values['counselor.email'],
      phone: values['counselor.phone'],
    });
    const message = 'Saved to Workforce board and counselor list.';
    setRememberNotice(message);
    announce(message);
  };

  const boardDatalistId = `billing-${stage}-board-options`;
  const counselorNameDatalistId = `billing-${stage}-counselor-name-options`;
  const counselorEmailDatalistId = `billing-${stage}-counselor-email-options`;

  return (
    <section className={styles.editor} aria-labelledby={`billing-${stage}-editor-heading`} data-editor={stage}>
      <div className={styles.editorHead}>
        <h3 ref={headingRef} tabIndex={-1} className={styles.editorTitle} id={`billing-${stage}-editor-heading`}>
          {stage.toUpperCase()} draft
        </h3>
        <button type="button" className={styles.secondaryButton} onClick={() => { clearMock(); onClose(); }}>
          Close editor
        </button>
      </div>
      <p className={styles.editorNote}>Saving creates a DRAFT version for review. It does not sign or send anything.</p>
      {refreshIssueDate ? <p className={styles.editorNote} role="status">Save the updated draft to use today’s date in America/Chicago and rebuild the current terms and evidence. Review the new PDF, then review this new version for signature.</p> : null}
      <section className={styles.draftFacts} aria-label={`${stage.toUpperCase()} class and cost summary`}>
        <h4 className={styles.sectionLabel}>Class and cost for this draft</h4>
        <dl className={styles.summary}>
          <div className={styles.draftWideFact}><dt>Class</dt><dd>{classFacts.name ?? 'Not provided'}</dd></div>
          {stage === 'j5' ? <div className={styles.draftWideFact}><dt>Class description</dt><dd>{classFacts.description ?? 'Not provided'}</dd></div> : null}
          <div><dt>Training hours</dt><dd>{classFacts.hours === null ? 'Not provided' : `${classFacts.hours} hours`}</dd></div>
          <div><dt>{stage === 'j5' ? 'Planned class start' : 'Actual class start'}</dt><dd>{classFacts.start ?? 'Not provided'}</dd></div>
          <div><dt>Calculated class end</dt><dd>{classFacts.end ?? 'Not provided'}</dd></div>
          {stage === 'j5' ? (
            <>
              <div><dt>Training and Fees</dt><dd>{formatUsdCents(TUITION_AND_FEES_CENTS)}</dd></div>
              <div><dt>Books &amp; Supplies</dt><dd>{formatUsdCents(0)}</dd></div>
              <div><dt>Total Required Cost</dt><dd>{formatUsdCents(TUITION_AND_FEES_CENTS)}</dd></div>
            </>
          ) : <div><dt>{TUITION_AND_FEES_LABEL}</dt><dd>{formatUsdCents(TUITION_AND_FEES_CENTS)}</dd></div>}
        </dl>
        {stage === 'j5' && review ? (
          <p className={styles.editorNote}>
            WAPAT Assessment Score: {nextScore == null ? 'No score on file' : `${nextScore}%`}
            {scoreChanged ? ` on next save (saved draft: ${savedScore == null ? 'not shown' : `${savedScore}%`})` : null}
          </p>
        ) : null}
        <p className={styles.editorNote}>Dates come from recorded {stage === 'j5' ? 'J5 readiness' : 'class-start'} evidence. Review the PDF before signing.</p>
      </section>

      {loadError ? (
        <div className={styles.alert} role="alert">
          <p>{loadError.message}</p>
          <button type="button" className={styles.secondaryButton} onClick={() => void (loaded.current ? runReview(values, fields) : load())}>
            Try again
          </button>
        </div>
      ) : null}

      {review ? (
        <form
          className={styles.editorForm}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!saveBlocked && !saving) void save();
          }}
        >
          <div className={styles.directoryPicker} role="group" aria-label="Saved boards and counselors">
            <div className={styles.fieldGrid}>
              <div className={styles.field}>
                <label htmlFor={`billing-${stage}-saved-board`} className={styles.fieldLabel}>
                  Saved Workforce Solutions boards
                </label>
                <select
                  id={`billing-${stage}-saved-board`}
                  className={styles.control}
                  value={selectedSavedBoard}
                  onChange={(e) => handleSelectSavedBoard(e.target.value)}
                >
                  <option value="">Choose a saved board or type a new one below…</option>
                  {effectiveDirectory.boards.map((board) => (
                    <option key={board} value={board}>
                      {board}
                    </option>
                  ))}
                </select>
              </div>
              <div className={styles.field}>
                <label htmlFor={`billing-${stage}-saved-counselor`} className={styles.fieldLabel}>
                  Saved board counselors
                </label>
                <select
                  id={`billing-${stage}-saved-counselor`}
                  className={styles.control}
                  value={selectedSavedCounselor}
                  onChange={(e) => handleSelectSavedCounselor(e.target.value)}
                >
                  <option value="">Choose a saved counselor or type a new one below…</option>
                  {counselorGroups.map((group) => (
                    <optgroup key={group.label} label={group.label}>
                      {group.entries.map((entry) => {
                        const val = counselorOptionValue(entry, effectiveDirectory.counselors);
                        return (
                          <option key={`${group.label}::${val}`} value={val}>
                            {formatCounselorOptionLabel(entry)}
                          </option>
                        );
                      })}
                    </optgroup>
                  ))}
                </select>
              </div>
            </div>
            <div className={styles.directoryActions}>
              <button
                type="button"
                className={`${styles.secondaryButton} ${styles.compactButton}`}
                disabled={!canRemember}
                onClick={handleRememberClick}
              >
                Remember board &amp; counselor
              </button>
              <p className={styles.fieldHint} role={rememberNotice ? 'status' : undefined}>
                {rememberNotice ?? 'New boards and counselors are also saved automatically when you save a draft.'}
              </p>
            </div>
          </div>

          <div className={styles.fieldGrid}>
            {fields.map((f) => {
              const id = `billing-${stage}-${f.replace('.', '-')}`;
              const error = errorFor(f);
              const hint = FIELD_HINTS[f];
              const source = initialSources[f];
              const sourceText =
                source === 'j5' ? 'Started from the J5 quote; you can change it.' : source && source !== 'none' && source !== 'draft' && source !== 'default' ? `From the ${CONTACT_SOURCE_LABELS[source]}; you can change it.` : null;
              const describedBy = [error ? `${id}-error` : null, hint || sourceText ? `${id}-hint` : null].filter(Boolean).join(' ') || undefined;
              const datalistId =
                f === 'boardName'
                  ? boardDatalistId
                  : f === 'counselor.name'
                    ? counselorNameDatalistId
                    : f === 'counselor.email'
                      ? counselorEmailDatalistId
                      : undefined;
              return (
                <div key={f} className={f === 'boardName' || f === 'boardInvoiceArtifactId' || f === 'minimumRequirements' ? styles.fieldFull : styles.field}>
                  <label htmlFor={id} className={styles.fieldLabel}>
                    {FIELD_LABELS[f]}
                  </label>
                  {f === 'minimumRequirements' ? (
                    <>
                      <select
                        aria-label="Minimum requirements preset"
                        className={styles.control}
                        value={!values[f] ? 'none' : values[f] === STANDARD_MINIMUM_REQUIREMENTS_TEXT ? 'standard' : 'custom'}
                        onChange={(e) => setField(f, e.target.value === 'standard' ? STANDARD_MINIMUM_REQUIREMENTS_TEXT : '')}
                      >
                        <option value="standard">Standard minimum requirements</option>
                        <option value="none">None (do not print)</option>
                        <option value="custom" disabled>Custom</option>
                      </select>
                      <textarea
                        id={id}
                        name={f}
                        className={styles.control}
                        rows={12}
                        value={values[f] ?? ''}
                        aria-invalid={error ? true : undefined}
                        aria-describedby={describedBy}
                        onChange={(e) => setField(f, e.target.value)}
                        onBlur={() => setTouched((t) => ({ ...t, [f]: true }))}
                      />
                    </>
                  ) : f === 'boardInvoiceArtifactId' ? (
                    <select
                      id={id}
                      className={styles.control}
                      value={values[f] ?? ''}
                      aria-invalid={error ? true : undefined}
                      aria-describedby={describedBy}
                      onChange={(e) => {
                        setField(f, e.target.value);
                        setTouched((t) => ({ ...t, [f]: true }));
                      }}
                    >
                      <option value="">No board invoice</option>
                      {invoiceChoices.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.fileName} ({shortHash(a.sha256)})
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      id={id}
                      name={f}
                      className={styles.control}
                      type={INPUT_TYPES[f] ?? 'text'}
                      list={datalistId}
                      autoComplete="off"
                      value={values[f] ?? ''}
                      aria-invalid={error ? true : undefined}
                      aria-describedby={describedBy}
                      onChange={(e) => setField(f, e.target.value)}
                      onBlur={() => {
                        if (f === 'boardName') {
                          const raw = values.boardName ?? '';
                          const canonical = canonicalizeBoardName(raw);
                          if (canonical && canonical !== raw) setField('boardName', canonical);
                        } else if (f === 'counselor.name' || f === 'counselor.email') {
                          const raw = (values[f] ?? '').replace(/\s+/gu, ' ').trim();
                          if (raw) {
                            const match =
                              f === 'counselor.email'
                                ? findMatchingCounselor(effectiveDirectory, { email: raw, boardName: values.boardName })
                                : findMatchingCounselor(effectiveDirectory, { name: raw, boardName: values.boardName });
                            const isExact =
                              match &&
                              (f === 'counselor.email'
                                ? match.email.toLowerCase() === raw.toLowerCase()
                                : match.name.toLowerCase() === raw.toLowerCase());
                            if (isExact && match) {
                              const siblingUpdates: Partial<Record<DraftField, string>> = {};
                              if (!values.boardName?.trim() && match.boardName && fields.includes('boardName')) {
                                siblingUpdates.boardName = canonicalizeBoardName(match.boardName);
                              }
                              if (!values['counselor.name']?.trim() && match.name && fields.includes('counselor.name')) {
                                siblingUpdates['counselor.name'] = match.name;
                              }
                              if (!values['counselor.email']?.trim() && match.email && fields.includes('counselor.email')) {
                                siblingUpdates['counselor.email'] = match.email;
                              }
                              if (!values['counselor.phone']?.trim() && match.phone && fields.includes('counselor.phone')) {
                                siblingUpdates['counselor.phone'] = formatBillingPhone(match.phone);
                              }
                              if (Object.keys(siblingUpdates).length > 0) setFields(siblingUpdates);
                            }
                          }
                        } else if (f === 'counselor.phone') {
                          const formatted = formatBillingPhone(values[f]);
                          if (formatted !== values[f]) setField(f, formatted);
                        }
                        setTouched((t) => ({ ...t, [f]: true }));
                      }}
                    />
                  )}
                  {hint || sourceText ? (
                    <p id={`${id}-hint`} className={styles.fieldHint}>
                      {[sourceText, hint].filter(Boolean).join(' ')}
                    </p>
                  ) : null}
                  {error ? (
                    <p id={`${id}-error`} className={styles.fieldError} data-code={error.code}>
                      {error.message}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>
          <datalist id={boardDatalistId}>
            {effectiveDirectory.boards.map((board) => (
              <option key={board} value={board} />
            ))}
          </datalist>
          <datalist id={counselorNameDatalistId}>
            {counselorNameDatalist.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          <datalist id={counselorEmailDatalistId}>
            {counselorEmailDatalist.map((email) => (
              <option key={email} value={email} />
            ))}
          </datalist>

          {reviewBlockers.length > 0 || saveBlockers.length > 0 ? (
            <div className={styles.blockers}>
              <p className={styles.sectionLabel}>Before this draft can be saved</p>
              <FieldBlockers blockers={saveBlockers.length > 0 ? saveBlockers : reviewBlockers} />
            </div>
          ) : null}
          {review.holds.length > 0 ? <p className={styles.holdNote}>This J6 records voucher or quote differences for the signer. They do not block preview or signing.</p> : null}

          {saveError ? (
            <div className={styles.alert} role="alert" data-code={saveError.body?.code}>
              <p>{saveError.message}</p>
              {saveError.body?.code === 'DRAFT_CONFLICT' || saveError.uncertain ? (
                <button
                  type="button"
                  className={styles.secondaryButton}
                  onClick={() => {
                    setSaveError(null);
                    setSaved(null);
                    void load();
                  }}
                >
                  Reload the draft
                </button>
              ) : null}
            </div>
          ) : null}

          <section className={styles.documentReview} aria-label={`${stage.toUpperCase()} preview`}>
            <p className={styles.editorNote}>Preview these fields, including unsaved changes. Missing information appears as “Not provided”.</p>
            <button type="button" className={styles.primaryButton} disabled={mockPending} onClick={() => void previewMock()}>
              {mockPending ? 'Creating preview…' : `Preview ${stage.toUpperCase()} PDF`}
            </button>
            {mockError ? <div className={styles.alert} role="alert"><p>{mockError.message}</p></div> : null}
            {visibleMock ? (
              <>
                <div className={styles.previewActions}>
                  <a className={styles.secondaryButton} href={visibleMock.url} target="_blank" rel="noopener noreferrer">Open {stage.toUpperCase()} PDF in a new tab</a>
                  <a className={styles.secondaryButton} href={visibleMock.url} download={`${stage.toUpperCase()}-PREVIEW.pdf`}>Download {stage.toUpperCase()} PDF</a>
                  <button type="button" className={styles.secondaryButton} onClick={clearMock}>Close preview</button>
                </div>
                <iframe className={styles.previewFrame} title={`Unsaved ${stage.toUpperCase()} PDF preview`} src={visibleMock.url} />
              </>
            ) : null}
          </section>

          <div className={styles.editorActions}>
            <button type="submit" className={styles.primaryButton} disabled={Boolean(saveBlocked) || saving} aria-describedby={`billing-${stage}-save-reason`}>
              {saving ? 'Saving…' : refreshIssueDate ? 'Save updated draft' : current ? 'Save draft changes' : 'Save draft'}
            </button>
            <p id={`billing-${stage}-save-reason`} className={styles.reason} aria-live="off">
              {saveBlocked ?? (reviewPending ? 'Checking the latest changes…' : review.versionHashIfSaved ? `Ready to save (version ${shortHash(review.versionHashIfSaved)}).` : 'Ready to save.')}
            </p>
          </div>
        </form>
      ) : !loadError ? (
        <p className={styles.muted}>Loading the draft…</p>
      ) : null}

      {current ? (
        <div className={styles.savedDraft} data-saved-version={current.version}>
          <p className={styles.savedLine}>
            <StatusTag tone="info">Draft saved</StatusTag> v{current.version} · {current.documentNumber} · version {shortHash(current.versionHash)}
          </p>
          <div className={styles.previewActions}>
            <a className={styles.secondaryButton} href={draftPreviewPath(memberId, caseId, stage, current.recordId, current.versionHash)} target="_blank" rel="noopener noreferrer">
              Open DRAFT PDF
            </a>
            <button type="button" className={styles.secondaryButton} aria-expanded={showPreview} onClick={() => setShowPreview((s) => !s)}>
              {showPreview ? 'Hide preview' : 'Show preview here'}
            </button>
          </div>
          {showPreview ? (
            <iframe
              className={styles.previewFrame}
              title={`${stage.toUpperCase()} DRAFT PDF preview`}
              src={draftPreviewPath(memberId, caseId, stage, current.recordId, current.versionHash)}
            />
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
