'use client';

import { useState, useCallback, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { requestFailureMessage, isConnectionFailure } from '@/lib/http/requestFailureCopy';
import { cx, useAnnounce, useFocusTrap } from '@/components/portal/kit';
import {
  X,
  Copy,
  Check,
  Clock,
  ClipboardList,
  CheckCircle2,
  Lightbulb,
  Target,
  BookOpenCheck,
  RotateCcw,
} from 'lucide-react';
import styles from './SkillMissionChallenge.module.css';

// ── Local type copies (server-only lib not importable here) ──────────────────

type MissionStatus = 'locked' | 'ready' | 'passed' | 'needs_retry';

type MissionResult = {
  verdict: 'passed' | 'needs_retry';
  coachingNote: string;
  starStory: string;
  resumeBullet: string;
  skillsUnlocked: string[];
};

/* Answers never ship to the client — the quiz-check endpoint grades each
   answer and returns the explanation after the student commits. */
type QuizQuestion = {
  text: string;
  options: [string, string, string, string];
};

type QuizCheckResponse = {
  correct: boolean;
  correctIndex: number;
  explanation: string;
};

type QuizCheckErrorPayload = {
  ok?: false;
  error?: string;
  code?: string;
};

type QuizCheckErrorState = {
  message: string;
  code: string | null;
  retryable: boolean;
  selectedIndex: number;
};

const DRAFT_STORAGE_PREFIX = 'skill-mission-draft:';

function readSavedDraft(missionKey: string): string {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage.getItem(`${DRAFT_STORAGE_PREFIX}${missionKey}`) ?? '' : '';
  } catch {
    return '';
  }
}

function writeSavedDraft(missionKey: string, value: string): void {
  try {
    if (typeof window === 'undefined') return;
    if (value) window.sessionStorage.setItem(`${DRAFT_STORAGE_PREFIX}${missionKey}`, value);
    else window.sessionStorage.removeItem(`${DRAFT_STORAGE_PREFIX}${missionKey}`);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

const NON_RETRYABLE_CODES = new Set([
  'unauthorized',
  'not_enrolled',
  'course_incomplete',
  'mission_not_found',
  'curriculum_version_mismatch',
  'invalid_request',
  'attempt_cap',
]);

function missionFailureCode(status: number, code?: string): string | null {
  if (status === 401) return 'unauthorized';
  if (status === 409) return 'curriculum_version_mismatch';
  if (status >= 500) {
    return code === 'save_failed' || code === 'coach_unavailable' || code === 'server_error' ? code : null;
  }
  if (status === 429) return code === 'attempt_cap' ? code : 'rate_limited';
  if (status === 403) return code === 'course_incomplete' || code === 'not_enrolled' ? code : null;
  if (status === 404) return 'mission_not_found';
  return status === 400 && code === 'invalid_request' ? code : null;
}

type SkillMissionSummaryItem = {
  key: string;
  draftOwnerId?: string;
  courseSlug: string;
  programSlug: string;
  programTitle: string;
  courseTitle: string;
  missionName: string;
  missionTagline: string;
  primaryAxis: string;
  skillLabels: string[];
  scenarioPrompt: string;
  evidenceHint: string;
  quizQuestions: QuizQuestion[];
  estimatedMinutes: number;
  status: MissionStatus;
  completedAt: Date | null;
  latestResult: MissionResult | null;
  aiToolResultId: string | null;
};

type MissionEvalResponse =
  | {
      ok: true;
      verdict: 'passed' | 'needs_retry';
      coachingNote: string;
      starStory: string;
      resumeBullet: string;
      skillsUnlocked: string[];
      quizCorrectCount: number;
      aiToolResultId: string | null;
      /** The mission was already passed; the stored pass came back unchanged. */
      alreadyPassed?: boolean;
    }
  | { ok: false; error: string; code?: string };

/* `correct` is local display state derived from the server's quiz-check
   response — only questionIndex/selectedIndex are sent to evaluate. */
type QuizAnswer = {
  questionIndex: number;
  selectedIndex: number;
  correct: boolean;
};

// ── Props ─────────────────────────────────────────────────────────────────────

type Props = {
  mission: SkillMissionSummaryItem;
  onClose: () => void;
  onComplete: (result: MissionEvalResponse & { ok: true }) => void;
  /** Optional refresh hook for stale-curriculum recovery (falls back to page reload). */
  onRefresh?: () => void;
  /** Proofs: skip quiz-check / evaluate POSTs and stay local. */
  preview?: boolean;
  /** Proofs: open a later phase without walking the quiz. */
  initialPhase?: 0 | 1 | 2 | 3 | 4;
  initialResult?: (MissionEvalResponse & { ok: true }) | null;
};

/** Mirrors the evaluate route: the response is trimmed, then 20 to 4000 characters. */
const MIN_RESPONSE_CHARS = 20;
const MAX_RESPONSE_CHARS = 4000;

/**
 * Every phase heading can take focus. When a phase or question changes, the
 * control the member just used unmounts and focus would drop to <body>, outside
 * the modal; the dialog moves it to the new heading instead, so a screen reader
 * announces the new step and the next Tab starts inside it.
 */
const phaseHeading = { tabIndex: -1, 'data-phase-heading': '' } as const;

const ctaClass = 'wa-kit-cta wa-kit-focus';
const ghostCtaClass = 'wa-kit-cta wa-kit-cta--ghost wa-kit-focus';

function previewPassResult(
  mission: SkillMissionSummaryItem,
): MissionEvalResponse & { ok: true } {
  const prior = mission.latestResult;
  return {
    ok: true,
    verdict: 'passed',
    coachingNote:
      prior?.coachingNote ?? 'This is a local proof overlay. Nothing was submitted.',
    starStory: prior?.starStory ?? mission.scenarioPrompt,
    resumeBullet:
      prior?.resumeBullet ?? `${mission.missionName}: completed the skill challenge.`,
    skillsUnlocked: prior?.skillsUnlocked.length
      ? prior.skillsUnlocked
      : mission.skillLabels,
    quizCorrectCount: mission.quizQuestions.length,
    aiToolResultId: mission.aiToolResultId,
  };
}

function CloseButton({ onClick }: { onClick: () => void }) {
  const t = useTranslations('skillMissions');
  return (
    <button
      type="button"
      className={cx('wa-kit-focus', styles.close)}
      aria-label={t('challenge.close')}
      onClick={onClick}
    >
      <X size={18} aria-hidden="true" />
    </button>
  );
}

function SkillChip({ label, green }: { label: string; green?: boolean }) {
  return <span className={cx('wa-kit-chip', green ? 'wa-kit-chip--green' : 'wa-kit-chip--neutral')}>{label}</span>;
}

function CopyButton({ text }: { text: string }) {
  const t = useTranslations('skillMissions');
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current !== null) window.clearTimeout(timer.current); }, []);
  return (
    <button
      type="button"
      className={cx('wa-kit-cta', 'wa-kit-cta--ghost', 'wa-kit-focus')}
      onClick={() => {
        // A blocked or missing clipboard leaves the label as "Copy": nothing was copied.
        navigator.clipboard?.writeText(text).then(
          () => {
            setCopied(true);
            if (timer.current !== null) window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setCopied(false), 1800);
          },
          () => undefined,
        );
      }}
      style={{ marginTop: 8 }}
    >
      <span aria-live="polite" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        {copied ? t('challenge.copied') : t('challenge.copy')}
      </span>
    </button>
  );
}

// ── Phase 0: Mission Intro ────────────────────────────────────────────────────

function PhaseIntro({ mission, onAccept, onClose }: { mission: SkillMissionSummaryItem; onAccept: () => void; onClose: () => void }) {
  const t = useTranslations('skillMissions');
  const scenarioPreview = mission.scenarioPrompt.length > 100
    ? mission.scenarioPrompt.slice(0, 100) + '…'
    : mission.scenarioPrompt;

  return (
    <div className={styles.dialog}>
      <CloseButton onClick={onClose} />

      <p className={styles.kicker}>{t('challenge.kicker')}</p>
      <h2 {...phaseHeading} className={cx('wa-kit-focus', styles.title)}>{mission.missionName}</h2>
      <p className={styles.lede}>{mission.missionTagline}</p>

      <div className={cx(styles.chipRow, styles.block)}>
        <span className="wa-kit-chip wa-kit-chip--neutral">
          <Clock aria-hidden="true" /> {t('panel.minutes', { minutes: mission.estimatedMinutes })}
        </span>
        <span className="wa-kit-chip wa-kit-chip--neutral">
          <ClipboardList aria-hidden="true" /> {t('challenge.quizSummary')}
        </span>
      </div>

      {mission.skillLabels.length > 0 && (
        <div className={styles.block}>
          <p className={styles.label}>{t('challenge.skillsToProve')}</p>
          <div className={styles.chipRow}>
            {mission.skillLabels.slice(0, 4).map((s) => (
              <SkillChip key={s} label={s} />
            ))}
          </div>
        </div>
      )}

      <div className={cx(styles.box, styles.block)}>
        <p className={styles.label}>{t('challenge.whatToProve')}</p>
        <p className={styles.boxItalic} style={{ margin: 0 }}>
          &ldquo;{scenarioPreview}&rdquo;
        </p>
      </div>

      <button type="button" className={ctaClass} onClick={onAccept}>
        {t('challenge.accept')}
      </button>
    </div>
  );
}

// ── Phase 1: Quiz ─────────────────────────────────────────────────────────────

function PhaseQuiz({
  mission,
  onFinish,
  onClose,
  onRefresh,
  preview = false,
  onDirty,
}: {
  mission: SkillMissionSummaryItem;
  onFinish: (answers: QuizAnswer[]) => void;
  onClose: () => void;
  onRefresh: () => void;
  preview?: boolean;
  onDirty: () => void;
}) {
  const t = useTranslations('skillMissions');
  const tCommon = useTranslations('common');
  const questions = mission.quizQuestions.slice(0, 3);
  const [currentQ, setCurrentQ] = useState(0);
  const [answers, setAnswers] = useState<QuizAnswer[]>([]);
  const [selectedThisQ, setSelectedThisQ] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<QuizCheckResponse | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<QuizCheckErrorState | null>(null);

  const question = questions[currentQ];
  const questionMounted = useRef(false);
  const questionRef = useRef<HTMLHeadingElement>(null);
  const optionsRef = useRef<HTMLDivElement>(null);
  const feedbackRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The first question is announced by the phase change itself.
    if (!questionMounted.current) { questionMounted.current = true; return; }
    questionRef.current?.focus({ preventScroll: true });
  }, [currentQ]);
  const isAnswered = feedback !== null;
  const isLast = currentQ === questions.length - 1;

  async function handleSelect(idx: number) {
    if (isAnswered || checking) return;
    onDirty();
    setSelectedThisQ(idx);
    setChecking(true);
    setCheckError(null);
    if (preview) {
      const fake: QuizCheckResponse = {
        correct: idx === 1,
        correctIndex: 1,
        explanation:
          idx === 1
            ? 'Cost Optimization is the pillar that covers spend, rightsizing, and unused resources.'
            : 'The well-architected Cost Optimization pillar is the one hiring managers want to hear.',
      };
      setFeedback(fake);
      setAnswers((prev) => [
        ...prev,
        { questionIndex: currentQ, selectedIndex: idx, correct: fake.correct },
      ]);
      setChecking(false);
      return;
    }
    try {
      const res = await fetch(
        `/api/skill-missions/${encodeURIComponent(mission.courseSlug)}/quiz-check`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            missionKey: mission.key,
            questionIndex: currentQ,
            selectedIndex: idx,
          }),
        },
      );
      if (!res.ok) {
        let payload: QuizCheckErrorPayload = {};
        try {
          payload = (await res.json()) as QuizCheckErrorPayload;
        } catch {
          payload = {};
        }
        const code = missionFailureCode(res.status, payload?.code);
        const translatedKey = code ? `challenge.errors.${code}` : null;
        const message = translatedKey && t.has(translatedKey)
          ? t(translatedKey)
          : res.status < 500 && typeof payload?.error === 'string' && payload.error.trim()
            ? payload.error.trim()
            : t('challenge.checkError');
        const retryable = !code || !NON_RETRYABLE_CODES.has(code);
        setCheckError({ message, code, retryable, selectedIndex: idx });
        return;
      }
      const data = (await res.json()) as QuizCheckResponse;
      if (typeof data?.correct !== 'boolean' || typeof data.explanation !== 'string' ||
          !Number.isInteger(data.correctIndex) || data.correctIndex < 0 || data.correctIndex >= questions[currentQ].options.length) {
        throw new Error('Incomplete quiz feedback');
      }
      setFeedback(data);
      setAnswers((prev) => [
        ...prev,
        { questionIndex: currentQ, selectedIndex: idx, correct: data.correct },
      ]);
    } catch (err) {
      const message = isConnectionFailure(err)
        ? tCommon('connectionError')
        : t('challenge.checkError');
      setCheckError({ message, code: null, retryable: true, selectedIndex: idx });
    } finally {
      setChecking(false);
    }
  }

  function handleNext() {
    if (isLast) {
      onFinish(answers);
    } else {
      setCurrentQ((q) => q + 1);
      setSelectedThisQ(null);
      setFeedback(null);
      setCheckError(null);
    }
  }

  // The option the member just chose is disabled while it is checked, which drops focus to
  // <body>. Land on the explanation when it arrives (the next Tab reaches "Next"), or back on
  // the selected option when the check failed, so the keyboard never ends up behind the dialog.
  useEffect(() => {
    if (feedback) feedbackRef.current?.focus();
  }, [feedback]);
  useEffect(() => {
    if (!checkError) return;
    const buttons = optionsRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
    if (!buttons || buttons.length === 0) return;
    (buttons[checkError.selectedIndex] ?? buttons[0])?.focus();
  }, [checkError]);

  return (
    <div className={styles.dialog}>
      <CloseButton onClick={onClose} />

      {/* Progress */}
      <div className={styles.quizTop}>
        <p className={styles.counter}>
          {t('challenge.questionCounter', { current: currentQ + 1, total: questions.length })}
        </p>
        <div className={styles.track} aria-hidden="true">
          <div
            className={styles.trackFill}
            style={{ width: `${((currentQ + (isAnswered ? 1 : 0)) / questions.length) * 100}%` }}
          />
        </div>
      </div>

      <h2 ref={questionRef} {...phaseHeading} className={cx('wa-kit-focus', styles.question)}>{question.text}</h2>

      {/* Options */}
      <div ref={optionsRef} className={styles.options}>
        {question.options.map((opt, idx) => {
          const isCorrect = feedback !== null && idx === feedback.correctIndex;
          const isSelected = selectedThisQ === idx;
          const state = isAnswered
            ? isCorrect
              ? 'correct'
              : isSelected
                ? 'wrong'
                : 'idle'
            : isSelected
              ? 'selected'
              : 'idle';

          return (
            <button
              key={idx}
              type="button"
              onClick={() => void handleSelect(idx)}
              disabled={isAnswered || checking}
              aria-pressed={isSelected}
              aria-busy={checking && isSelected}
              data-state={state}
              className={cx('wa-kit-focus', styles.option)}
            >
              <span className={styles.optionKey} aria-hidden="true">
                {state === 'correct' ? (
                  <Check size={14} />
                ) : state === 'wrong' ? (
                  <X size={14} />
                ) : (
                  String.fromCharCode(65 + idx)
                )}
              </span>
              <span>
                {opt}
                {state === 'correct' ? <span className="sr-only"> {t('challenge.correctAnswerSr')}</span> : null}
                {state === 'wrong' ? <span className="sr-only"> {t('challenge.wrongAnswerSr')}</span> : null}
              </span>
            </button>
          );
        })}
      </div>

      {/* Checking / error states */}
      {checking && <p className={styles.status}>{t('challenge.checking')}</p>}
      {checkError && (
        <div role="alert" className={cx(styles.error)}>
          <p style={{ margin: 0 }}>{checkError.message}</p>
          {checkError.code === 'curriculum_version_mismatch' || checkError.code === 'unauthorized' || checkError.retryable ? (
            <div className={styles.errorActions}>
              {checkError.code === 'curriculum_version_mismatch' ? (
                <button type="button" className={ghostCtaClass} onClick={onRefresh}>
                  {t('challenge.reloadMission')}
                </button>
              ) : checkError.code === 'unauthorized' ? (
                <Link href="/login?redirectTo=/dashboard/missions" className={ghostCtaClass}>
                  {t('challenge.signInAgain')}
                </Link>
              ) : (
                <button
                  type="button"
                  className={ghostCtaClass}
                  onClick={() => void handleSelect(checkError.selectedIndex)}
                  disabled={checking}
                >
                  {t('challenge.retryCheck')}
                </button>
              )}
            </div>
          ) : null}
        </div>
      )}

      {/* Explanation */}
      {feedback && (
        <div
          ref={feedbackRef}
          tabIndex={-1}
          role="status"
          aria-live="polite"
          className={cx('wa-kit-focus', styles.feedback)}
          data-tone={feedback.correct ? 'correct' : 'review'}
        >
          {feedback.correct ? <CheckCircle2 size={16} aria-hidden="true" /> : <Lightbulb size={16} aria-hidden="true" />}
          <p>
            <strong>{feedback.correct ? t('challenge.correct') : t('challenge.explainWhy')}</strong> {feedback.explanation}
          </p>
        </div>
      )}

      {isAnswered && (
        <button type="button" className={ctaClass} onClick={handleNext}>
          {isLast ? t('challenge.seeResult') : t('challenge.next')}
        </button>
      )}
    </div>
  );
}

// ── Phase 2: Scenario Response ────────────────────────────────────────────────

function PhaseScenario({
  mission,
  quizAnswers,
  onSubmit,
  onBack,
  onClose,
  onRefresh,
  onDirty,
  initialResponse,
  onResponseChange,
}: {
  mission: SkillMissionSummaryItem;
  quizAnswers: QuizAnswer[];
  onSubmit: (response: string) => Promise<void>;
  onBack: () => void;
  onClose: () => void;
  onRefresh: () => void;
  onDirty: () => void;
  initialResponse: string;
  onResponseChange: (response: string) => void;
}) {
  const [response, setResponse] = useState(initialResponse);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [coachHint, setCoachHint] = useState<{
    hint: string;
    focusSkills: string[];
    checklist: string[];
    remainingHintsToday: number;
    generatedBy: 'ai' | 'template';
  } | null>(null);
  const [hintLoading, setHintLoading] = useState(false);
  const [hintError, setHintError] = useState<string | null>(null);
  const submitting = useRef(false);
  const errorRef = useRef<HTMLDivElement>(null);
  const t = useTranslations('skillMissions');
  const tCommon = useTranslations('common');
  const hintId = `${mission.key}-scenario-hint`;

  // The server trims before it counts, so whitespace never counts as an answer.
  const trimmed = response.trim();
  const charCount = trimmed.length;
  const wordCount = trimmed ? trimmed.split(/\s+/).length : 0;
  const correctCount = quizAnswers.filter((a) => a.correct).length;
  const canSubmit = charCount >= MIN_RESPONSE_CHARS;

  async function handleRequestHint() {
    if (hintLoading) return;
    setHintLoading(true);
    setHintError(null);
    try {
      const res = await fetch(`/api/skill-missions/${encodeURIComponent(mission.courseSlug)}/hint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          missionKey: mission.key,
          scenarioDraft: response.slice(0, 4_000),
        }),
      });
      const payload = (await res.json().catch(() => null)) as {
        ok?: boolean;
        hint?: string;
        focusSkills?: string[];
        checklist?: string[];
        remainingHintsToday?: number;
        generatedBy?: 'ai' | 'template';
        error?: string;
      } | null;
      if (!res.ok || !payload?.ok || !payload.hint) {
        setHintError(payload?.error ?? 'Could not load a coaching hint right now.');
        return;
      }
      setCoachHint({
        hint: payload.hint,
        focusSkills: Array.isArray(payload.focusSkills) ? payload.focusSkills : [],
        checklist: Array.isArray(payload.checklist) ? payload.checklist : [],
        remainingHintsToday: typeof payload.remainingHintsToday === 'number' ? payload.remainingHintsToday : 0,
        generatedBy: payload.generatedBy === 'ai' ? 'ai' : 'template',
      });
    } catch (err) {
      setHintError(
        requestFailureMessage(
          err,
          { connection: tCommon('connectionError'), fallback: 'Could not load a coaching hint right now.' },
          'skill-mission-hint',
        ),
      );
    } finally {
      setHintLoading(false);
    }
  }

  async function handleSubmit() {
    // A ref, not state: a second click in the same tick must not send a second request.
    if (!canSubmit || submitting.current) return;
    submitting.current = true;
    setLoading(true);
    setError(null);
    setErrorCode(null);
    try {
      await onSubmit(response);
    } catch (err) {
      const code = err instanceof Error && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? (err as { code: string }).code
        : null;
      setErrorCode(code);
      setError(
        requestFailureMessage(
          err,
          { connection: tCommon('connectionError'), fallback: t('challenge.fallbackError') },
          'skill-mission',
        ),
      );
      setLoading(false);
      submitting.current = false;
    }
  }

  // The submit button is disabled while the request runs, which drops focus to <body>.
  // After a failure, move it to the message so the next Tab reaches Submit again.
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  // Parts are joined with a middle dot so each phrase stays one translatable unit.
  const countText = [
    t('challenge.wordCount', { count: wordCount }),
    wordCount >= 150 ? t('challenge.enoughForStar') : wordCount >= 50 ? t('challenge.addResult') : null,
    trimmed && !canSubmit ? t('challenge.minChars', { min: MIN_RESPONSE_CHARS }) : null,
    response.length >= MAX_RESPONSE_CHARS - 200
      ? t('challenge.charCount', { count: response.length, max: MAX_RESPONSE_CHARS })
      : null,
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');

  return (
    <div className={styles.dialog}>
      <CloseButton onClick={onClose} />

      {/* Quiz score recap */}
      <div
        className={cx('wa-kit-chip', correctCount === 3 ? 'wa-kit-chip--green' : 'wa-kit-chip--neutral', styles.recap)}
      >
        {correctCount === 3 ? <Target aria-hidden="true" /> : <BookOpenCheck aria-hidden="true" />}
        {t('challenge.recap', { correct: correctCount, total: 3 })}
      </div>

      <h2 {...phaseHeading} className={cx('wa-kit-focus', styles.title)}>{t('challenge.scenarioTitle')}</h2>
      <p className={styles.lede}>{t('challenge.scenarioLede')}</p>

      {/* Scenario blockquote */}
      <blockquote className={styles.quote}>{mission.scenarioPrompt}</blockquote>

      {/* Textarea */}
      <textarea
        aria-label={t('challenge.responseLabel')}
        aria-describedby={hintId}
        className={cx('wa-kit-focus', styles.textarea)}
        disabled={loading}
        value={response}
        maxLength={MAX_RESPONSE_CHARS}
        onChange={(e) => { setResponse(e.target.value); onResponseChange(e.target.value); onDirty(); }}
        rows={8}
        placeholder={t('challenge.responsePlaceholder')}
      />

      {/* Word count */}
      <p id={hintId} className={styles.count} data-ready={wordCount >= 150 ? 'true' : 'false'}>
        {countText}
      </p>

      {/* Evidence hint */}
      <div className={styles.tip}>
        <strong>{t('challenge.tip')}</strong> {mission.evidenceHint}
      </div>

      {/* Optional adaptive pre-submission coaching hint */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={ghostCtaClass}
            onClick={handleRequestHint}
            disabled={hintLoading || loading}
            aria-busy={hintLoading}
            style={{ fontSize: 13 }}
          >
            <Lightbulb size={14} aria-hidden="true" style={{ marginRight: 6 }} />
            {hintLoading ? 'Getting coaching hint…' : 'Need a coaching hint?'}
          </button>
          {coachHint ? (
            <span style={{ fontSize: 13, color: 'var(--wa-muted)' }}>
              {coachHint.remainingHintsToday} hint{coachHint.remainingHintsToday === 1 ? '' : 's'} left today
            </span>
          ) : null}
        </div>

        {hintError ? (
          <div role="alert" style={{ fontSize: 13, color: 'var(--wa-danger-text)' }}>
            {hintError}
          </div>
        ) : null}

        {coachHint ? (
          <div
            data-testid="skill-mission-coaching-hint"
            style={{
              padding: 12,
              borderRadius: 'var(--wa-radius-sm)',
              border: '1px solid var(--wa-border)',
              background: 'var(--wa-bg)',
              fontSize: 13,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
            }}
          >
            <div style={{ fontWeight: 700, color: 'var(--wa-text)' }}>
              Coaching hint {coachHint.generatedBy === 'template' ? '(starter guide)' : ''}
            </div>
            <p style={{ margin: 0, color: 'var(--wa-text)', fontSize: 13 }}>{coachHint.hint}</p>
            {coachHint.focusSkills.length > 0 ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {coachHint.focusSkills.map((skill) => (
                  <span key={skill} className="wa-kit-chip wa-kit-chip--neutral" style={{ fontSize: 13 }}>
                    {skill}
                  </span>
                ))}
              </div>
            ) : null}
            {coachHint.checklist.length > 0 ? (
              <ul style={{ margin: '2px 0 0', paddingLeft: 18, color: 'var(--wa-muted-strong)', fontSize: 13 }}>
                {coachHint.checklist.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>

      {error && (
        <div ref={errorRef} tabIndex={-1} role="alert" className={cx('wa-kit-focus', styles.error)}>
          <p style={{ margin: 0 }}>{error}</p>
          {errorCode === 'curriculum_version_mismatch' ? (
            <div className={styles.errorActions}>
              <button type="button" className={ghostCtaClass} onClick={onRefresh}>
                {t('challenge.reloadMission')}
              </button>
            </div>
          ) : errorCode === 'unauthorized' ? (
            <div className={styles.errorActions}>
              <Link href="/login?redirectTo=/dashboard/missions" className={ghostCtaClass}>
                {t('challenge.signInAgain')}
              </Link>
            </div>
          ) : null}
        </div>
      )}

      <div className={styles.actions}>
        <button
          type="button"
          className={ctaClass}
          onClick={handleSubmit}
          disabled={!canSubmit || loading}
          aria-busy={loading}
          style={{ opacity: canSubmit ? 1 : 0.5 }}
        >
          {loading ? (
            <>
              <span className={styles.spinner} aria-hidden="true" />
              {t('challenge.coaching')}
            </>
          ) : (
            t('challenge.submit')
          )}
        </button>
        <button type="button" onClick={onBack} disabled={loading} className={cx('wa-kit-focus', styles.textButton)}>
          {t('challenge.back')}
        </button>
      </div>
    </div>
  );
}

// ── Phase 3: AI Coaching Result ───────────────────────────────────────────────

function PhaseResult({
  result,
  onContinue,
  onClose,
}: {
  result: MissionEvalResponse & { ok: true };
  onContinue: () => void;
  onClose: () => void;
}) {
  const t = useTranslations('skillMissions');
  const passed = result.verdict === 'passed';
  const tone = passed ? 'passed' : 'review';
  // The mission was passed before: this attempt was practice, and the saved pass stands.
  const practice = result.alreadyPassed === true;

  return (
    <div className={styles.dialog}>
      <CloseButton onClick={onClose} />

      <h2 {...phaseHeading} className={cx('wa-kit-focus', styles.resultHead)} data-verdict={tone}>
        {passed ? <CheckCircle2 size={22} aria-hidden="true" /> : <RotateCcw size={22} aria-hidden="true" />}
        {passed ? (practice ? t('challenge.practiceComplete') : t('challenge.passedTitle')) : t('challenge.tryAgain')}
      </h2>

      {practice ? (
        <p className={styles.lede}>{t('challenge.practiceNote')}</p>
      ) : null}

      {/* Coaching note */}
      <p className={styles.coaching} data-verdict={tone}>
        {result.coachingNote}
      </p>

      {passed && (
        <>
          {/* Skills unlocked */}
          {result.skillsUnlocked.length > 0 && (
            <div className={styles.block}>
              <p className={styles.label}>{t('challenge.skillsDemonstrated')}</p>
              <div className={styles.chipRow}>
                {result.skillsUnlocked.map((s) => (
                  <SkillChip key={s} label={s} green />
                ))}
              </div>
            </div>
          )}

          {/* Resume bullet */}
          <div className={styles.block}>
            <p className={styles.label}>{t('challenge.resumeBullet')}</p>
            <div className={cx(styles.box, styles.boxItalic)}>{result.resumeBullet}</div>
            <CopyButton text={result.resumeBullet} />
          </div>

          {/* STAR story */}
          <div className={styles.block}>
            <p className={styles.label}>{t('challenge.starStory')}</p>
            <div className={cx(styles.box, styles.boxPre)}>{result.starStory}</div>
            <CopyButton text={result.starStory} />
          </div>

          <button
            type="button"
            className={ctaClass}
            onClick={onContinue}
            aria-label={practice ? t('challenge.done') : t('challenge.continueLabel')}
          >
            {practice ? t('challenge.done') : t('challenge.continue')}
          </button>
        </>
      )}

      {!passed && (
        <>
          <div className={cx(styles.box, styles.block)}>
            <p className={styles.label}>{t('challenge.reviewTitle')}</p>
            <p style={{ margin: 0 }}>{t('challenge.reviewBody')}</p>
          </div>

          <button type="button" className={ghostCtaClass} onClick={onClose}>
            {t('challenge.closeReview')}
          </button>
        </>
      )}
    </div>
  );
}

// ── Phase 4: Celebration ──────────────────────────────────────────────────────

function PhaseCelebration({
  result,
  onComplete,
}: {
  result: MissionEvalResponse & { ok: true };
  onComplete: () => void;
}) {
  const t = useTranslations('skillMissions');
  return (
    <div className={cx(styles.dialog, styles.dialogCenter)}>
      <CheckCircle2 size={28} aria-hidden="true" className={styles.celebrateIcon} />
      <h2 {...phaseHeading} className={cx('wa-kit-focus', styles.title)} style={{ paddingRight: 0, fontSize: 20 }}>
        {t('challenge.passedTitle')}
      </h2>
      <p className={styles.lede}>{t('challenge.celebrateLede')}</p>

      {/* Resume bullet spotlight */}
      <div className={styles.spotlight}>
        <p className={styles.label}>{t('challenge.newBullet')}</p>
        <p>{result.resumeBullet}</p>
      </div>

      {result.skillsUnlocked.length > 0 && (
        <div className={styles.block} style={{ textAlign: 'left' }}>
          <p className={styles.label}>{t('challenge.skillsAdded')}</p>
          <div className={styles.chipRow}>
            {result.skillsUnlocked.map((s) => (
              <SkillChip key={s} label={s} green />
            ))}
          </div>
        </div>
      )}

      <div className={cx(styles.actions, styles.actionsCenter)}>
        <Link href="/dashboard/ai-tools/resume-studio" className={ghostCtaClass}>
          {t('challenge.openStudio')}
        </Link>
        <button type="button" className={ctaClass} onClick={onComplete}>
          {t('challenge.doneCheck')}
        </button>
      </div>
    </div>
  );
}

// ── Root component ────────────────────────────────────────────────────────────

function ChallengeDialog({
  mission,
  onClose,
  onComplete,
  onRefresh,
  preview = false,
  initialPhase = 0,
  initialResult = null,
}: Props) {
  const [phase, setPhase] = useState<0 | 1 | 2 | 3 | 4>(initialPhase);
  const [quizAnswers, setQuizAnswers] = useState<QuizAnswer[]>([]);
  const [evalResult, setEvalResult] = useState<(MissionEvalResponse & { ok: true }) | null>(initialResult);
  const draftKey = !preview && mission.draftOwnerId ? `${mission.draftOwnerId}:${mission.key}` : null;
  const [scenarioDraft, setScenarioDraft] = useState(() => draftKey ? readSavedDraft(draftKey) : '');
  const [closeNotice, setCloseNotice] = useState('');
  const t = useTranslations('skillMissions');
  const handleRefresh = useCallback(() => {
    if (onRefresh) onRefresh();
    else if (typeof window !== 'undefined') window.location.reload();
  }, [onRefresh]);
  const handleScenarioDraftChange = useCallback(
    (value: string) => {
      setScenarioDraft(value);
      if (draftKey) writeSavedDraft(draftKey, value);
    },
    [draftKey],
  );
  const dirty = useRef(false);
  const evaluating = useRef(false);
  const announce = useAnnounce();
  const markDirty = () => { dirty.current = true; };
  const requestClose = () => {
    if (!preview && evaluating.current) {
      const notice = t('challenge.closeNotice');
      setCloseNotice(notice); announce(notice, 'assertive');
      return;
    }
    if (!preview && dirty.current && !window.confirm(t('challenge.leaveConfirm'))) return;
    onClose();
  };
  const dialogRef = useFocusTrap<HTMLDivElement>(true, { onEscape: requestClose });
  const phaseMounted = useRef(false);
  useEffect(() => {
    // The first phase keeps the trap's initial focus (Close); later phases take the heading.
    if (!phaseMounted.current) { phaseMounted.current = true; return; }
    dialogRef.current?.querySelector<HTMLElement>('[data-phase-heading]')?.focus({ preventScroll: true });
  }, [phase, dialogRef]);
  useEffect(() => {
    // Lock both scroll roots: portal pages set overflow on the document element.
    // Preserve existing inline values so closing cannot undo another surface's lock.
    const roots = [document.documentElement, document.body];
    const previous = roots.map((root) => root.style.overflowY);
    roots.forEach((root) => { root.style.overflowY = 'hidden'; });
    return () => roots.forEach((root, index) => { root.style.overflowY = previous[index]; });
  }, []);
  useEffect(() => {
    const protectPractice = (event: BeforeUnloadEvent) => {
      if (!preview && (dirty.current || evaluating.current)) event.preventDefault();
    };
    window.addEventListener('beforeunload', protectPractice);
    return () => window.removeEventListener('beforeunload', protectPractice);
  }, [preview]);

  const submitScenario = useCallback(
    async (scenarioResponse: string) => {
      if (preview) {
        setEvalResult(previewPassResult(mission));
        setPhase(3);
        return;
      }
      // One evaluation at a time: the server also replays a stored pass, but
      // a second request should never leave the browser.
      if (evaluating.current) return;
      evaluating.current = true;
      setCloseNotice('');
      try {
        const res = await fetch(
          `/api/skill-missions/${encodeURIComponent(mission.courseSlug)}/evaluate`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              missionKey: mission.key,
              // Server re-grades from the catalog — only the selections go up.
              quizAnswers: quizAnswers.map(({ questionIndex, selectedIndex }) => ({
                questionIndex,
                selectedIndex,
              })),
              scenarioResponse,
            }),
          },
        );

        // Keep proxy HTML / invalid JSON on the translated connection-error path.
        const data: MissionEvalResponse | null = await res.json();
        if (!res.ok || data?.ok !== true ||
            (data.verdict !== 'passed' && data.verdict !== 'needs_retry') ||
            typeof data.coachingNote !== 'string' || !Array.isArray(data.skillsUnlocked) ||
            !data.skillsUnlocked.every((label) => typeof label === 'string') ||
            typeof data.starStory !== 'string' || typeof data.resumeBullet !== 'string') {
          const failure = data?.ok === false ? data : null;
          const code = missionFailureCode(res.status, failure?.code);
          const key = code ? 'challenge.errors.' + code : null;
          const err = new Error(key && t.has(key) ? t(key) : t('challenge.fallbackError'));
          if (code) (err as Error & { code?: string }).code = code;
          throw err;
        }

        setEvalResult(data);
        dirty.current = false;
        if (draftKey) writeSavedDraft(draftKey, '');
        setPhase(3);
      } finally {
        evaluating.current = false;
        setCloseNotice('');
      }
    },
    [mission, quizAnswers, preview, t, draftKey],
  );

  function handleQuizFinish(answers: QuizAnswer[]) {
    setQuizAnswers(answers);
    setPhase(2);
  }

  function handleComplete() {
    if (evalResult) {
      onComplete(evalResult);
    }
  }

  function handleResultContinue() {
    if (evalResult?.verdict !== 'passed') return;
    // A practice pass has nothing new to celebrate: the first pass is saved.
    if (evalResult.alreadyPassed) handleComplete();
    else setPhase(4);
  }

  const overlayClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) requestClose();
  };

  return (
    <div
      ref={dialogRef}
      className={styles.overlay}
      data-surface="warm"
      onClick={overlayClick}
      role="dialog"
      aria-modal="true"
      aria-label={mission.missionName}
    >
      {closeNotice ? <p role="status" className={styles.notice}>{closeNotice}</p> : null}
      {phase === 0 && (
        <PhaseIntro mission={mission} onAccept={() => setPhase(1)} onClose={requestClose} />
      )}
      {phase === 1 && (
        <PhaseQuiz mission={mission} onFinish={handleQuizFinish} onClose={requestClose} onRefresh={handleRefresh} preview={preview} onDirty={markDirty} />
      )}
      {phase === 2 && (
        <PhaseScenario
          mission={mission}
          quizAnswers={quizAnswers}
          onSubmit={submitScenario}
          onBack={() => setPhase(1)}
          onClose={requestClose}
          onRefresh={handleRefresh}
          onDirty={markDirty}
          initialResponse={scenarioDraft}
          onResponseChange={handleScenarioDraftChange}
        />
      )}
      {phase === 3 && evalResult && (
        <PhaseResult result={evalResult} onContinue={handleResultContinue} onClose={requestClose} />
      )}
      {phase === 4 && evalResult && (
        <PhaseCelebration result={evalResult} onComplete={handleComplete} />
      )}
    </div>
  );
}

/**
 * The overlay renders in a portal on <body>. Rendered in place it inherited
 * its parent's layout: inside `.wa-space-y-6` its `margin-top` pushed the
 * fixed scrim 24px down and left the top of the page (header and menu)
 * uncovered and clickable behind the open dialog.
 */
export default function SkillMissionChallenge(props: Props) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => { setHost(document.body); }, []);
  if (!host) return null;
  return createPortal(<ChallengeDialog key={`${props.mission.draftOwnerId}:${props.mission.key}`} {...props} />, host);
}

/** Proof-only: overlay intro without POSTing quiz-check / evaluate. */
export function SkillMissionChallengePreview({
  mission,
  state,
}: {
  mission: SkillMissionSummaryItem;
  /** `passed` opens the quiet pass overlay without walking the quiz. */
  state?: 'challenge' | 'passed';
}) {
  const canned = previewPassResult(mission);
  return (
    <SkillMissionChallenge
      mission={mission}
      preview
      initialPhase={state === 'passed' ? 4 : 0}
      initialResult={state === 'passed' ? canned : null}
      onClose={() => undefined}
      onComplete={() => undefined}
    />
  );
}
