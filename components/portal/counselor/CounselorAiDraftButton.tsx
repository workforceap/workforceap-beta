'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Check, Copy, Send, Sparkles, X } from 'lucide-react';
import { PortalInlineSpinner } from '@/components/portal/PortalInlineSpinner';
import { StatusTag } from '@/components/portal/kit';
import { fetchWithTimeout } from '@/lib/fetchWithTimeout';
import { describeMemberRequestException, readMemberRequestFailure } from '@/lib/portal/memberRequestFailure';

export type OutreachDraftMode = 'auto' | 'momentum' | 'stuck_check_in' | 'interview_ready' | 'sync_check';

const MODE_OPTIONS: Array<{ value: OutreachDraftMode; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'momentum', label: 'Momentum' },
  { value: 'stuck_check_in', label: 'Stuck check-in' },
  { value: 'interview_ready', label: 'Interview ready' },
  { value: 'sync_check', label: 'Sync check' },
];

const REQUEST_TIMEOUT_MS = 20_000;

interface DraftResponse {
  draft?: {
    subject?: string;
    body?: string;
    recommendedMode?: Exclude<OutreachDraftMode, 'auto'>;
    evidenceUsed?: string[];
    counselorOnlyNote?: string;
  };
  attribution?: {
    displayName?: string;
    isTeam?: boolean;
  };
  generatedBy?: 'ai' | 'template';
}

export interface CounselorAiDraftButtonProps {
  memberId: string;
  memberName: string;
}

export default function CounselorAiDraftButton({ memberId, memberName }: CounselorAiDraftButtonProps) {
  const titleId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  const [open, setOpen] = useState(false);
  const [selectedMode, setSelectedMode] = useState<OutreachDraftMode>('auto');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [recommendedMode, setRecommendedMode] = useState<Exclude<OutreachDraftMode, 'auto'> | null>(null);
  const [evidenceUsed, setEvidenceUsed] = useState<string[]>([]);
  const [counselorOnlyNote, setCounselorOnlyNote] = useState<string | null>(null);
  const [attributionName, setAttributionName] = useState<string>('The WorkforceAP Counselor Team');
  const [generatedBy, setGeneratedBy] = useState<'ai' | 'template' | null>(null);
  const [copied, setCopied] = useState(false);
  const [sending, setSending] = useState(false);
  const [sentMessage, setSentMessage] = useState<string | null>(null);

  const generateDraft = useCallback(async (mode: OutreachDraftMode) => {
    setSelectedMode(mode);
    setLoading(true);
    setError(null);
    setSentMessage(null);
    try {
      const res = await fetchWithTimeout(
        '/api/counselor/outreach-draft',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ memberId, mode, channel: 'message' }),
        },
        REQUEST_TIMEOUT_MS,
      );
      if (!res.ok) {
        setError(await readMemberRequestFailure(res));
        return;
      }
      const data = (await res.json()) as DraftResponse;
      if (!data.draft?.body) {
        setError('Could not generate a draft right now.');
        return;
      }
      setSubject(data.draft.subject ?? '');
      setBody(data.draft.body);
      setRecommendedMode(data.draft.recommendedMode ?? null);
      setEvidenceUsed(Array.isArray(data.draft.evidenceUsed) ? data.draft.evidenceUsed : []);
      setCounselorOnlyNote(data.draft.counselorOnlyNote ?? null);
      setAttributionName(data.attribution?.displayName?.trim() || 'The WorkforceAP Counselor Team');
      setGeneratedBy(data.generatedBy ?? 'template');
    } catch (err) {
      setError(describeMemberRequestException(err));
    } finally {
      setLoading(false);
    }
  }, [memberId]);

  const handleClose = useCallback(() => {
    setOpen(false);
    queueMicrotask(() => triggerRef.current?.focus());
  }, []);

  useEffect(() => {
    if (!open) return;
    closeBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, handleClose]);

  function handleOpen() {
    setOpen(true);
    void generateDraft('auto');
  }

  async function handleCopy() {
    const text = subject.trim() ? `${subject.trim()}\n\n${body}` : body;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError('Copy failed — select and copy the draft text manually.');
    }
  }

  async function handleSend() {
    const trimmed = body.trim();
    if (!trimmed) {
      setError('Draft body cannot be empty.');
      return;
    }
    setSending(true);
    setError(null);
    setSentMessage(null);
    const activeMode = recommendedMode ?? (selectedMode === 'auto' ? 'stuck_check_in' : selectedMode);
    const templateId = activeMode === 'momentum' || activeMode === 'interview_ready'
      ? 'momentum_check_in'
      : 'check_in';
    try {
      const res = await fetchWithTimeout(
        '/api/counselor/nudge',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            memberId,
            templateId,
            overrideBody: trimmed,
          }),
        },
        REQUEST_TIMEOUT_MS,
      );
      if (!res.ok) {
        setError(await readMemberRequestFailure(res));
        return;
      }
      setSentMessage('Sent to the member counselor message thread.');
    } catch (err) {
      setError(describeMemberRequestException(err));
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={handleOpen}
        className="btn btn-outline btn-sm wa-kit-focus"
        style={{
          minHeight: 44,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          fontSize: 13,
          fontWeight: 700,
        }}
      >
        <Sparkles size={14} aria-hidden="true" />
        Draft outreach with AI
      </button>

      {open ? (
        <div
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) handleClose();
          }}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 60,
            background: 'color-mix(in srgb, var(--wa-text) 45%, transparent)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            data-testid="student-ai-outreach-dialog"
            style={{
              width: '100%',
              maxWidth: 640,
              maxHeight: '90vh',
              display: 'flex',
              flexDirection: 'column',
              background: 'var(--wa-surface)',
              border: '1px solid var(--wa-border)',
              borderTop: '3px solid var(--wa-accent)',
              borderRadius: 'var(--wa-radius-sm)',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'space-between',
                gap: 12,
                padding: '14px 16px',
                borderBottom: '1px solid var(--wa-border)',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <h2 id={titleId} style={{ margin: 0, fontSize: 15, fontWeight: 800, color: 'var(--wa-text)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Sparkles size={15} aria-hidden="true" style={{ color: 'var(--wa-accent)' }} />
                    AI Outreach Draft for {memberName}
                  </h2>
                  {generatedBy ? (
                    <StatusTag tone={generatedBy === 'ai' ? 'info' : 'muted'}>
                      {generatedBy === 'ai' ? 'AI Draft' : 'Template'}
                    </StatusTag>
                  ) : null}
                  {recommendedMode ? (
                    <StatusTag tone="warn">{recommendedMode.replace(/_/g, ' ')}</StatusTag>
                  ) : null}
                </div>
                <p style={{ margin: 0, fontSize: 13, color: 'var(--wa-muted)' }}>
                  Preview only — nothing is sent until you approve and click Send.
                </p>
              </div>
              <button
                ref={closeBtnRef}
                type="button"
                onClick={handleClose}
                aria-label="Close AI outreach draft"
                className="btn btn-muted btn-sm wa-kit-focus"
                style={{ minHeight: 44, minWidth: 44, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>

            <div style={{ padding: '14px 16px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div role="group" aria-label="Outreach tone" style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {MODE_OPTIONS.map((opt) => {
                  const active = selectedMode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={active}
                      disabled={loading}
                      onClick={() => void generateDraft(opt.value)}
                      className="wa-kit-focus"
                      style={{
                        minHeight: 44,
                        padding: '6px 12px',
                        borderRadius: 999,
                        fontSize: 13,
                        fontWeight: 700,
                        cursor: loading ? 'wait' : 'pointer',
                        border: `1.5px solid ${active ? 'var(--wa-accent)' : 'var(--wa-border)'}`,
                        background: active ? 'var(--wa-accent-soft)' : 'var(--wa-bg)',
                        color: active ? 'var(--wa-accent-text)' : 'var(--wa-text)',
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              {loading ? (
                <div style={{ fontSize: 13, color: 'var(--wa-muted)', display: 'flex', alignItems: 'center', gap: 8, paddingBlock: 12 }}>
                  <PortalInlineSpinner size={14} />
                  Drafting from verified learner signals…
                </div>
              ) : null}

              {error ? (
                <div role="alert" style={{ fontSize: 13, fontWeight: 600, color: 'var(--wa-danger-text)' }}>
                  {error}
                </div>
              ) : null}

              {sentMessage ? (
                <div role="status" style={{ fontSize: 13, fontWeight: 600, color: 'var(--wa-success-dark)' }}>
                  {sentMessage}
                </div>
              ) : null}

              {!loading && body ? (
                <>
                  {evidenceUsed.length > 0 ? (
                    <ul
                      aria-label="Verified evidence used"
                      style={{
                        margin: 0,
                        padding: 0,
                        listStyle: 'none',
                        border: '1px solid var(--wa-border)',
                        borderRadius: 'var(--wa-radius-sm)',
                        background: 'var(--wa-bg)',
                      }}
                    >
                      {evidenceUsed.map((item, idx) => (
                        <li
                          key={`${idx}-${item}`}
                          style={{
                            padding: '8px 12px',
                            fontSize: 13,
                            lineHeight: 1.4,
                            color: 'var(--wa-text)',
                            borderBottom: idx === evidenceUsed.length - 1 ? 'none' : '1px solid var(--wa-border)',
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 8,
                          }}
                        >
                          <span
                            aria-hidden="true"
                            style={{ width: 6, height: 6, borderRadius: 999, background: 'var(--wa-info)', flexShrink: 0, marginTop: 6 }}
                          />
                          <span>{item}</span>
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  {counselorOnlyNote ? (
                    <div
                      style={{
                        fontSize: 13,
                        padding: '8px 12px',
                        borderRadius: 'var(--wa-radius-sm)',
                        background: 'var(--wa-gold-soft)',
                        color: 'var(--wa-gold-dark)',
                      }}
                    >
                      <strong>Counselor-only note:</strong> {counselorOnlyNote}
                    </div>
                  ) : null}

                  <p style={{ margin: 0, fontSize: 13, color: 'var(--wa-muted)', borderLeft: '2px solid var(--wa-border)', paddingLeft: 10 }}>
                    Signed as: <strong style={{ color: 'var(--wa-text)' }}>{attributionName}</strong>
                  </p>

                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, fontWeight: 700, color: 'var(--wa-text)' }}>
                    Subject
                    <input
                      type="text"
                      value={subject}
                      onChange={(e) => setSubject(e.target.value)}
                      className="wa-kit-focus"
                      style={{
                        minHeight: 44,
                        fontSize: 13,
                        padding: '8px 10px',
                        borderRadius: 'var(--wa-radius-sm)',
                        border: '1px solid var(--wa-border)',
                        background: 'var(--wa-bg)',
                        color: 'var(--wa-text)',
                      }}
                    />
                  </label>

                  <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, fontWeight: 700, color: 'var(--wa-text)' }}>
                    Message body
                    <textarea
                      rows={6}
                      value={body}
                      onChange={(e) => setBody(e.target.value)}
                      className="wa-kit-focus"
                      style={{
                        fontSize: 13,
                        lineHeight: 1.45,
                        padding: '8px 10px',
                        borderRadius: 'var(--wa-radius-sm)',
                        border: '1px solid var(--wa-border)',
                        background: 'var(--wa-bg)',
                        color: 'var(--wa-text)',
                        resize: 'vertical',
                      }}
                    />
                  </label>
                </>
              ) : null}
            </div>

            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'flex-end',
                gap: 8,
                padding: '12px 16px',
                borderTop: '1px solid var(--wa-border)',
                background: 'var(--wa-surface)',
              }}
            >
              <button
                type="button"
                className="btn btn-outline btn-sm wa-kit-focus"
                disabled={!body || loading}
                onClick={handleCopy}
                style={{ minHeight: 44, padding: '8px 12px', fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm wa-kit-focus"
                disabled={!body || loading || sending}
                onClick={handleSend}
                style={{ minHeight: 44, padding: '8px 14px', fontSize: 13, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                {sending ? <PortalInlineSpinner size={14} /> : <Send size={14} aria-hidden="true" />}
                Send via Counselor Message
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
