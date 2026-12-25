'use client';

import { useEffect, useMemo, useRef, useState, useCallback, type ReactNode } from 'react';
import PortalRecordLink from '@/components/portal/PortalRecordLink';
import { usePathname, useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
// "last activity" prints through the shared formatter: the active app locale and
// a fixed IANA zone (PORTAL_TIMEZONE, America/Chicago), never the runtime's own
// zone. A UTC server render and a browser elsewhere therefore print the same
// text, so React raises no hydration mismatch (#418, which dropped html.dark).
import { formatDate } from '@/lib/i18n/date';
import { DEFAULT_LOCALE, isAppLocale } from '@/lib/i18n/config';
import { requestFailureMessage } from '@/lib/http/requestFailureCopy';
import { fetchWithTimeout } from '@/lib/fetchWithTimeout';
import { describeMemberRequestException, readMemberRequestFailure } from '@/lib/portal/memberRequestFailure';
import { ATTENTION_REASON_META } from '@/lib/attention/reasons';
import { toAtRiskMemberRow, type AtRiskFactor, type AtRiskMember, type SavedAtRiskCase } from '@/lib/member/atRiskRow';
import {
  BookOpen,
  Check,
  Copy,
  Filter,
  MessageSquare,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  ShieldHalf,
  Sparkles,
  TriangleAlert} from 'lucide-react';
import { PortalInlineSpinner } from '@/components/portal/PortalInlineSpinner';
import type { LucideIcon } from 'lucide-react';
import {
  DesignSurface,
  KitEmptyState,
  SectionHeader,
  StatusTag,
  colorVar,
  textColorVar,
  type KitColor,
  type KitTone} from '@/components/portal/kit';
import { KitTablePager } from '@/components/portal/kit/KitTableShell';
import AtRiskDetailModal from './AtRiskDetailModal';
import styles from './AtRiskDashboard.module.css';
import { programDisplayTitle } from '@/lib/content/programTitle';

/**
 * Counselor "At-risk members" — Command Center redesign.
 *
 * Reskins the triage dashboard onto the shared portal kit (wa-kit-* classes,
 * --wa-* tokens, lucide icons) so it reads as the same surface as
 * CounselorHomeKit. All data loading, filtering, sorting, selection, and the
 * PATCH-based Ack/Resolve/bulk-acknowledge actions are unchanged from the
 * legacy version — only the presentation layer was rebuilt: severity KPI
 * tiles up top, a single responsive list of severity-coded cards (replacing
 * the old separate desktop table / mobile card branches) as the hero.
 *
 * Split into a data-fetching container (`AtRiskDashboard`, the default
 * export used by the real /counselor/at-risk route) and a presentational
 * `AtRiskDashboardView` that takes members + a couple of mutation callbacks
 * as props — so app/dev/staff/counselor-atrisk can render the exact same
 * surface against static mock data, with no auth/DB dependency.
 */

// ─── Types ──────────────────────────────────────────────────────────────────

// Row shape lives in lib/member/atRiskRow so the server loader, this client
// and the dev showcase share one definition. Re-exported for existing imports.
export type { AtRiskFactor, AtRiskMember };

interface ApiResponse {
  count: number;
  threshold: number;
  results: SavedAtRiskCase[];
}

// ─── Constants ──────────────────────────────────────────────────────────────

/** A hung request must fail visibly instead of leaving "Refreshing…" on screen forever. */
const AT_RISK_REQUEST_TIMEOUT_MS = 20_000;

/**
 * The attention model's vocabulary for a saved case. Printed next to every
 * row and above the list so this page and /counselor/today agree on what
 * "at risk" means (lib/attention/reasons.ts owns the rule; nothing here
 * re-derives it).
 */
const RISK_ALERT_REASON = ATTENTION_REASON_META.risk_alert;

const RISK_LEVEL_ORDER: Array<AtRiskMember['riskLevel']> = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];

const RISK_SORT_INDEX: Record<AtRiskMember['riskLevel'], number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3};

type SortMode = 'risk' | 'last_activity';

function activityTimestamp(m: AtRiskMember): number {
  const t = m.lastActivityAt ? Date.parse(m.lastActivityAt) : NaN;
  return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
}

function compareActivity(a: AtRiskMember, b: AtRiskMember): number {
  const left = activityTimestamp(a);
  const right = activityTimestamp(b);
  return left === right ? 0 : left < right ? -1 : 1;
}

const RISK_CONFIG: Record<
  AtRiskMember['riskLevel'],
  { label: string; color: KitColor; tone: KitTone; icon: LucideIcon }
> = {
  // Same severity→color mapping as QueueRow / StatusTag app-wide: the brand
  // crimson accent carries "critical", not a separate true-red. `tone` is the
  // same mapping in KitTone terms for the severity StatSparkTiles.
  CRITICAL: { label: 'Critical', color: 'accent', tone: 'alert', icon: ShieldAlert },
  HIGH: { label: 'High', color: 'gold', tone: 'warn', icon: ShieldHalf },
  MEDIUM: { label: 'Medium', color: 'info', tone: 'info', icon: ShieldCheck },
  LOW: { label: 'Low', color: 'success', tone: 'ok', icon: ShieldCheck }};

const STATUS_LABEL: Record<AtRiskMember['status'], string> = {
  open: 'Open',
  acknowledged: 'Acknowledged',
  resolved: 'Resolved',
  escalated: 'Escalated'};

const STATUS_TONE: Record<AtRiskMember['status'], KitTone> = {
  open: 'alert',
  acknowledged: 'info',
  resolved: 'ok',
  escalated: 'danger'};

/** Hover tooltips for severity chips (matches THRESHOLDS in lib/member/atRiskScoring.ts). */
const SEVERITY_TOOLTIP: Record<AtRiskMember['riskLevel'], string> = {
  CRITICAL: 'Score ≥70. Highest urgency—call or message within 24–48 hours.',
  HIGH: 'Score 50–69. Strong risk signals—contact this week.',
  MEDIUM: 'Score 30–49. Watch and nudge if the score climbs.',
  LOW: 'Score under 30. Normal support cadence unless it worsens.'};

const STATUS_TOOLTIP: Record<AtRiskMember['status'], string> = {
  open: 'Not yet acknowledged in the dashboard—triage these first in your weekly pass.',
  acknowledged: 'You or your team started outreach or took ownership; still working the case.',
  resolved: 'Risk mitigated, member exited, or situation documented—use when the case is truly closed.',
  escalated: 'Escalated to admin for additional support—admin team should review.'};

// ─── Helpers ────────────────────────────────────────────────────────────────

function scoreLevel(score: number): AtRiskMember['riskLevel'] {
  if (score >= 70) return 'CRITICAL';
  if (score >= 50) return 'HIGH';
  if (score >= 30) return 'MEDIUM';
  return 'LOW';
}

/** Opaque-in-light soft tints, each paired with its text twin (KIT_GUIDE §1). */
const SOFT_TINT: Partial<Record<KitColor, string>> = {
  accent: 'var(--wa-accent-soft)',
  gold: 'var(--wa-gold-soft)',
  info: 'var(--wa-info-soft)',
  success: 'var(--wa-success-soft)'};

function ScoreBadge({ score }: { score: number }) {
  const level = scoreLevel(score);
  const tierColor = RISK_CONFIG[level].color;
  const c = colorVar(tierColor);
  return (
    <span
      title={`Risk score ${score}. ${SEVERITY_TOOLTIP[level]}`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 40,
        height: 40,
        borderRadius: '50%',
        fontWeight: 800,
        fontSize: 13,
        // The fill hue is for the ring only; the number uses the text twin
        // on the matching soft tint so it clears 4.5:1 in both themes.
        color: textColorVar(tierColor),
        background: SOFT_TINT[tierColor] ?? 'var(--wa-surface-2)',
        border: `2px solid color-mix(in srgb, ${c} 40%, transparent)`,
        flexShrink: 0,
        fontVariantNumeric: 'tabular-nums'}}
    >
      {score}
    </span>
  );
}

// ─── Presentational view ────────────────────────────────────────────────────

export type HitlOutreachUiAction =
  | 'approve_stall_email'
  | 'send_momentum_email'
  | 'snooze_outreach'
  | 'dismiss_outreach';

export interface AtRiskDashboardViewProps {
  /** Full at-risk member list (unfiltered) — all filtering/sorting happens in the view. */
  members: AtRiskMember[];
  /** True while the initial fetch is in flight and no members are loaded yet. */
  loading?: boolean;
  /** Set when the initial fetch failed and no members are loaded yet. */
  error?: string | null;
  /** Re-run the initial fetch (wired to the error state's Retry button). */
  onRetry?: () => void;
  /** Reload the list from the server on demand (Refresh button beside the results header). */
  onRefresh?: () => void;
  /** Persist a single status change (Ack/Resolve row buttons). */
  onUpdateStatus: (alertId: string, status: 'acknowledged' | 'resolved' | 'escalated') => Promise<void>;
  /** Persist a bulk-acknowledge over the given (already-open-filtered) alert ids. */
  onBulkAcknowledge: (alertIds: string[]) => Promise<{ failed: number; total: number }>;
  /** Optional HITL outreach action handler (Approve stall / Send momentum / Snooze / Dismiss). */
  onHitlAction?: (alertId: string, action: HitlOutreachUiAction, queueId: string) => Promise<{ message: string; outcome: string }>;
}

export function AtRiskDashboardView({
  members,
  loading = false,
  error = null,
  onRetry,
  onRefresh,
  onUpdateStatus,
  onBulkAcknowledge,
  onHitlAction}: AtRiskDashboardViewProps) {
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const pathname = usePathname();
  const params = useSearchParams();
  const tEmpty = useTranslations('empty');
  // Local mirror of `members` so the detail modal's status-change callback
  // (which — matching the legacy behavior — only syncs local UI state, it
  // does not itself call the PATCH endpoint) can update the list instantly.
  const [localMembers, setLocalMembers] = useState<AtRiskMember[]>(members);
  useEffect(() => {
    setLocalMembers(members);
  }, [members]);

  // Filters
  const [severityFilter, setSeverityFilter] = useState<AtRiskMember['riskLevel'] | 'all'>(() => {
    const value = params?.get('severity');
    return RISK_LEVEL_ORDER.includes(value as AtRiskMember['riskLevel']) ? value as AtRiskMember['riskLevel'] : 'all';
  });
  const [statusFilter, setStatusFilter] = useState<AtRiskMember['status'] | 'all'>(() => {
    const value = params?.get('caseStatus');
    return value && Object.hasOwn(STATUS_LABEL, value) ? value as AtRiskMember['status'] : 'all';
  });
  const [unacknowledgedOnly, setUnacknowledgedOnly] = useState(() => params?.get('unacknowledged') === '1');
  const [sortMode, setSortMode] = useState<SortMode>(() => params?.get('riskSort') === 'last_activity' ? 'last_activity' : 'risk');

  // Search + program filter
  const [searchQuery, setSearchQuery] = useState(() => params?.get('caseSearch') ?? '');
  const [programFilter, setProgramFilter] = useState<string>(() => params?.get('caseProgram') ?? 'all');

  const returnParams = new URLSearchParams(params?.toString() ?? '');
  for (const [key, value] of Object.entries({
    severity: severityFilter === 'all' ? '' : severityFilter,
    caseStatus: statusFilter === 'all' ? '' : statusFilter,
    unacknowledged: unacknowledgedOnly ? '1' : '', riskSort: sortMode,
    caseSearch: searchQuery, caseProgram: programFilter === 'all' ? '' : programFilter,
  })) {
    if (value) returnParams.set(key, value);
    else returnParams.delete(key);
  }
  const returnTo = `${pathname || '/counselor/at-risk'}${returnParams.size ? `?${returnParams.toString()}` : ''}`;

  // Selection
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Detail modal
  const [detailMember, setDetailMember] = useState<AtRiskMember | null>(null);

  // Co-pilot split-workspace drawer selection & draft state
  const drawerRef = useRef<HTMLElement>(null);
  const [activeAlertId, setActiveAlertId] = useState<string | null>(null);
  const [draftAlertId, setDraftAlertId] = useState<string | null>(null);
  const [draftLoading, setDraftLoading] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftSubject, setDraftSubject] = useState('');
  const [draftBody, setDraftBody] = useState('');
  const [draftMode, setDraftMode] = useState<'momentum' | 'stuck_check_in' | 'interview_ready' | 'sync_check' | null>(null);
  const [draftEvidence, setDraftEvidence] = useState<string[]>([]);
  const [draftNote, setDraftNote] = useState<string | null>(null);
  const [draftAttribution, setDraftAttribution] = useState<string>('The WorkforceAP Counselor Team');
  const [draftSource, setDraftSource] = useState<'ai' | 'template' | null>(null);
  const [draftCopied, setDraftCopied] = useState(false);
  const [draftSending, setDraftSending] = useState(false);
  const [draftSentMessage, setDraftSentMessage] = useState<string | null>(null);

  // Action states
  const [actingIds, setActingIds] = useState<Set<string>>(new Set());
  const [bulkActionLoading, setBulkActionLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [queuePage, setQueuePage] = useState(1);
  const AT_RISK_PAGE_SIZE = 15;

  const programOptions = useMemo(() => {
    const set = new Set<string>();
    for (const m of localMembers) {
      if (m.enrolledProgram) set.add(m.enrolledProgram);
    }
    return Array.from(set).sort();
  }, [localMembers]);

  const filteredMembers = useMemo(() => {
    let rows = localMembers;
    const q = searchQuery.trim().toLowerCase();
    if (q) {
      rows = rows.filter(
        (m) =>
          m.name.toLowerCase().includes(q) ||
          m.email.toLowerCase().includes(q)
      );
    }
    if (severityFilter !== 'all') {
      rows = rows.filter((m) => m.riskLevel === severityFilter);
    }
    if (statusFilter !== 'all') {
      rows = rows.filter((m) => m.status === statusFilter);
    }
    if (programFilter !== 'all') {
      rows = rows.filter((m) => m.enrolledProgram === programFilter);
    }
    if (unacknowledgedOnly) {
      rows = rows.filter((m) => m.status === 'open');
    }
    const ranked = [...rows];
    if (sortMode === 'risk') {
      ranked.sort((a, b) => {
        const byRisk = RISK_SORT_INDEX[a.riskLevel] - RISK_SORT_INDEX[b.riskLevel];
        if (byRisk !== 0) return byRisk;
        if (b.score !== a.score) return b.score - a.score;
        const byUpdate = Date.parse(b.alertUpdatedAt) - Date.parse(a.alertUpdatedAt);
        return byUpdate || a.alertId.localeCompare(b.alertId);
      });
    } else {
      ranked.sort((a, b) => {
        const byActivity = compareActivity(a, b);
        if (byActivity !== 0) return byActivity;
        const byRisk = RISK_SORT_INDEX[a.riskLevel] - RISK_SORT_INDEX[b.riskLevel];
        if (byRisk !== 0) return byRisk;
        return b.score - a.score;
      });
    }
    return ranked;
  }, [localMembers, searchQuery, severityFilter, statusFilter, programFilter, unacknowledgedOnly, sortMode]);

  const severityCounts = useMemo(() => {
    const counts: Record<AtRiskMember['riskLevel'], number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
    for (const m of localMembers) counts[m.riskLevel]++;
    return counts;
  }, [localMembers]);

  const statusCounts = useMemo(() => {
    const counts: Record<AtRiskMember['status'], number> = { open: 0, acknowledged: 0, resolved: 0, escalated: 0 };
    for (const m of localMembers) counts[m.status]++;
    return counts;
  }, [localMembers]);

  // Flat hairline KPI strip counts (derived honestly from loaded rows)
  const commandKpis = useMemo(() => {
    const SLA_MS = 48 * 60 * 60 * 1000;
    const now = Date.now();
    let needHitl = 0;
    let slaOverdue = 0;
    let makingProgress = 0;
    let syncUnverified = 0;
    for (const m of localMembers) {
      if (m.pendingHitlOutreach || m.status === 'open') needHitl++;
      if (m.status === 'open') {
        const createdTs = Date.parse(m.alertCreatedAt);
        const ageExceeded = Number.isFinite(createdTs) && now - createdTs >= SLA_MS;
        const idleDaysExceeded = (m.pendingHitlOutreach?.daysSinceAnyActivity ?? 0) >= 2;
        if (ageExceeded || idleDaysExceeded) slaOverdue++;
      }
      if (m.pendingHitlOutreach?.verdict === 'making_progress' || m.status === 'resolved') {
        makingProgress++;
      }
      if (
        m.pendingHitlOutreach?.verdict === 'sync_unverified' ||
        m.factors.some((f) => /sync|unverified/i.test(`${f.name} ${f.description}`))
      ) {
        syncUnverified++;
      }
    }
    return { needHitl, slaOverdue, makingProgress, syncUnverified };
  }, [localMembers]);

  const activeMember = useMemo(
    () => filteredMembers.find((m) => m.alertId === activeAlertId) ?? filteredMembers[0] ?? null,
    [filteredMembers, activeAlertId],
  );

  // Guard against showing a previous member's drafted text under a newly selected row.
  const activeDraftMatches = activeMember !== null && draftAlertId === activeMember.alertId;

  const clearDraftFields = useCallback(() => {
    setDraftAlertId(null);
    setDraftError(null);
    setDraftSubject('');
    setDraftBody('');
    setDraftMode(null);
    setDraftEvidence([]);
    setDraftNote(null);
    setDraftAttribution('The WorkforceAP Counselor Team');
    setDraftSource(null);
    setDraftCopied(false);
    setDraftSentMessage(null);
  }, []);

  const selectActiveMember = useCallback((alertId: string) => {
    setActiveAlertId(alertId);
    if (draftAlertId && draftAlertId !== alertId) {
      clearDraftFields();
    }
  }, [draftAlertId, clearDraftFields]);

  const requestCopilotDraft = useCallback(async (
    target: AtRiskMember,
    mode: 'auto' | 'momentum' | 'stuck_check_in' | 'interview_ready' | 'sync_check',
  ) => {
    setActiveAlertId(target.alertId);
    if (draftAlertId !== target.alertId) {
      clearDraftFields();
    }
    setDraftAlertId(target.alertId);
    setDraftLoading(true);
    setDraftError(null);
    setDraftSentMessage(null);
    drawerRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    try {
      const res = await fetchWithTimeout(
        '/api/counselor/outreach-draft',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ memberId: target.userId, mode, channel: 'message' }),
        },
        AT_RISK_REQUEST_TIMEOUT_MS,
      );
      if (!res.ok) {
        setDraftError(await readMemberRequestFailure(res));
        return;
      }
      const data = (await res.json()) as {
        draft?: {
          subject?: string;
          body?: string;
          recommendedMode?: 'momentum' | 'stuck_check_in' | 'interview_ready' | 'sync_check';
          evidenceUsed?: string[];
          counselorOnlyNote?: string;
        };
        attribution?: {
          displayName?: string;
          isTeam?: boolean;
        };
        generatedBy?: 'ai' | 'template';
      };
      if (!data.draft?.body) {
        setDraftError('Could not generate a draft right now.');
        return;
      }
      setDraftSubject(data.draft.subject ?? '');
      setDraftBody(data.draft.body);
      setDraftMode(data.draft.recommendedMode ?? (mode === 'auto' ? null : mode));
      setDraftEvidence(Array.isArray(data.draft.evidenceUsed) ? data.draft.evidenceUsed : []);
      setDraftNote(data.draft.counselorOnlyNote ?? null);
      setDraftAttribution(data.attribution?.displayName?.trim() || 'The WorkforceAP Counselor Team');
      setDraftSource(data.generatedBy ?? 'template');
    } catch (err) {
      setDraftError(describeMemberRequestException(err));
    } finally {
      setDraftLoading(false);
    }
  }, [draftAlertId, clearDraftFields]);

  async function handleCopyCopilotDraft() {
    const text = draftSubject.trim() ? `${draftSubject.trim()}\n\n${draftBody}` : draftBody;
    try {
      await navigator.clipboard.writeText(text);
      setDraftCopied(true);
      setTimeout(() => setDraftCopied(false), 1800);
    } catch {
      setDraftError('Copy failed — select and copy the draft text manually.');
    }
  }

  async function handleApproveAndSendDraft() {
    if (!activeMember || !activeDraftMatches) return;
    const trimmed = draftBody.trim();
    if (!trimmed) {
      setDraftError('Draft body cannot be empty.');
      return;
    }
    setDraftSending(true);
    setDraftError(null);
    setDraftSentMessage(null);
    const templateId =
      draftMode === 'momentum' || draftMode === 'interview_ready'
        ? 'momentum_check_in'
        : 'check_in';
    try {
      const res = await fetchWithTimeout(
        '/api/counselor/nudge',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            memberId: activeMember.userId,
            templateId,
            overrideBody: trimmed,
          }),
        },
        AT_RISK_REQUEST_TIMEOUT_MS,
      );
      if (!res.ok) {
        setDraftError(await readMemberRequestFailure(res));
        return;
      }
      setDraftSentMessage('Sent to the member counselor message thread.');
    } catch (err) {
      setDraftError(describeMemberRequestException(err));
    } finally {
      setDraftSending(false);
    }
  }

  const allSelectedOnPage = filteredMembers.length > 0 && filteredMembers.every((m) => selectedIds.has(m.alertId));

  function toggleSelectAll() {
    if (allSelectedOnPage) {
      const next = new Set(selectedIds);
      for (const m of filteredMembers) next.delete(m.alertId);
      setSelectedIds(next);
    } else {
      const next = new Set(selectedIds);
      for (const m of filteredMembers) next.add(m.alertId);
      setSelectedIds(next);
    }
  }

  function toggleSelectOne(alertId: string) {
    const next = new Set(selectedIds);
    if (next.has(alertId)) next.delete(alertId);
    else next.add(alertId);
    setSelectedIds(next);
  }

  async function updateStatus(alertId: string, status: 'acknowledged' | 'resolved' | 'escalated') {
    setActingIds((prev) => new Set(prev).add(alertId));
    setActionError(null);
    try {
      await onUpdateStatus(alertId, status);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(alertId);
        return next;
      });
    } catch (err) {
      setActionError(requestFailureMessage(err, { connection: tCommon('connectionError'), fallback: 'Failed to update status' }, 'at-risk-status'));
    } finally {
      setActingIds((prev) => {
        const next = new Set(prev);
        next.delete(alertId);
        return next;
      });
    }
  }

  async function runHitlAction(alertId: string, action: HitlOutreachUiAction, queueId: string) {
    if (!onHitlAction) return;
    // Only the server knows whether a failed action can be retried. Discard
    // this queue ID before refreshing; never replay the PATCH automatically.
    const reloadDecision = async () => {
      setLocalMembers((rows) => rows.map((row) =>
        row.alertId === alertId && row.pendingHitlOutreach?.queueId === queueId
          ? { ...row, pendingHitlOutreach: null }
          : row,
      ));
      await onRefresh?.();
    };
    setActingIds((prev) => new Set(prev).add(alertId));
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await onHitlAction(alertId, action, queueId);
      setActionNotice(res.message);
      if (res.outcome === 'blocked_sync_unverified') {
        await reloadDecision();
        return;
      }
      setLocalMembers((prev) =>
        prev.map((m) => {
          if (m.alertId !== alertId) return m;
          const nextStatus = res.outcome === 'dismissed' ? 'resolved' : 'acknowledged';
          return {
            ...m,
            status: nextStatus,
            pendingHitlOutreach: null,
          };
        }),
      );
    } catch (err) {
      setActionError(requestFailureMessage(err, { connection: tCommon('connectionError'), fallback: 'Failed to process outreach action' }, 'at-risk-hitl'));
      await reloadDecision();
    } finally {
      setActingIds((prev) => {
        const next = new Set(prev);
        next.delete(alertId);
        return next;
      });
    }
  }

  async function bulkAcknowledge() {
    setActionError(null);
    const openAlertIds = Array.from(selectedIds).filter((alertId) => {
      const m = localMembers.find((x) => x.alertId === alertId);
      return m?.status === 'open';
    });
    if (openAlertIds.length === 0) {
      setActionError('No open (unacknowledged) alerts among the selected rows.');
      return;
    }
    setBulkActionLoading(true);
    try {
      const { failed, total } = await onBulkAcknowledge(openAlertIds);
      if (failed > 0) {
        setActionError(`${failed} of ${total} updates failed. Refreshing…`);
      }
      setSelectedIds(new Set());
    } catch (err) {
      setActionError(requestFailureMessage(err, { connection: tCommon('connectionError'), fallback: 'Bulk update failed' }, 'at-risk-bulk-acknowledge'));
    } finally {
      setBulkActionLoading(false);
    }
  }

  function handleStatusChange(alertId: string, status: 'acknowledged' | 'resolved' | 'escalated') {
    setLocalMembers((prev) =>
      prev.map((m) => (m.alertId === alertId ? { ...m, status } : m))
    );
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(alertId);
      return next;
    });
  }

  const openSelectedCount = useMemo(() => {
    let n = 0;
    for (const alertId of selectedIds) {
      const m = localMembers.find((x) => x.alertId === alertId);
      if (m?.status === 'open') n += 1;
    }
    return n;
  }, [selectedIds, localMembers]);

  function clearAllFilters() {
    setSeverityFilter('all');
    setStatusFilter('all');
    setProgramFilter('all');
    setUnacknowledgedOnly(false);
    setSearchQuery('');
  }

  const hasActiveFilters = severityFilter !== 'all' || statusFilter !== 'all' || programFilter !== 'all' || unacknowledgedOnly;

  // ─── Loading / Error ──────────────────────────────────────────────────────

  if (loading && localMembers.length === 0) {
    return (
      <DesignSurface surface="dense">
        <div
          role="status"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12, padding: '3rem 1rem', color: 'var(--wa-muted)', fontSize: 'var(--wa-type-meta)' }}
        >
          <PortalInlineSpinner size={20} />
          <span>Loading at-risk members…</span>
        </div>
      </DesignSurface>
    );
  }

  // A failed load is `unavailable` + danger (role="alert"), never a confirmed
  // empty list (KIT_GUIDE §6); the server's plain-language sentence is the body.
  if (error && localMembers.length === 0) {
    return (
      <DesignSurface surface="dense">
        <KitEmptyState
          framed
          kind="unavailable"
          tone="danger"
          headingAs="h2"
          data-testid="at-risk-load-failed"
          title={tEmpty('counselor.atRiskUnavailable.title')}
          description={error}
          icon={<TriangleAlert size={13} aria-hidden="true" />}
          primaryAction={onRetry ? { label: tEmpty('counselor.atRiskUnavailable.action'), onClick: onRetry } : undefined}
          secondaryAction={{ label: tEmpty('counselor.atRiskUnavailable.secondary'), href: '/counselor' }}
        />
      </DesignSurface>
    );
  }

  // ─── Main render ──────────────────────────────────────────────────────────

  return (
    <DesignSurface surface="dense">
      <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
        <div className={styles.subviewContextBar}>
          <span className={styles.subviewEyebrow}>Today Workspace · At-Risk &amp; AI Co-Pilot Triage</span>
          <a href="/counselor/today" className={styles.subviewBackLink}>
            &larr; Today overview
          </a>
        </div>

        {/* Flat hairline 4-KPI strip (dense staff, tabular-nums, zero nested card soup) */}
        <section className={styles.kpiStrip} aria-label="Caseload command KPIs">
          <div className={styles.kpiCell}>
            <span className={styles.kpiLabel}>
              <span className={styles.kpiDot} aria-hidden="true" style={{ background: 'var(--wa-gold)' }} />
              Need HITL Review
            </span>
            <span className={styles.kpiValue} style={{ color: 'var(--wa-gold-dark)' }}>
              {commandKpis.needHitl}
            </span>
            <span className={styles.kpiHint}>Pending outreach approval</span>
          </div>
          <div className={styles.kpiCell}>
            <span className={styles.kpiLabel}>
              <span className={styles.kpiDot} aria-hidden="true" style={{ background: 'var(--wa-danger)' }} />
              Message SLA &gt;48h
            </span>
            <span className={styles.kpiValue} style={{ color: 'var(--wa-accent-text)' }}>
              {commandKpis.slaOverdue}
            </span>
            <span className={styles.kpiHint}>Open alerts past 48 hours</span>
          </div>
          <div className={styles.kpiCell}>
            <span className={styles.kpiLabel}>
              <span className={styles.kpiDot} aria-hidden="true" style={{ background: 'var(--wa-success)' }} />
              Making Progress
            </span>
            <span className={styles.kpiValue} style={{ color: 'var(--wa-success-dark)' }}>
              {commandKpis.makingProgress}
            </span>
            <span className={styles.kpiHint}>Active momentum or resolved</span>
          </div>
          <div className={styles.kpiCell}>
            <span className={styles.kpiLabel}>
              <span className={styles.kpiDot} aria-hidden="true" style={{ background: 'var(--wa-info)' }} />
              Sync Unverified
            </span>
            <span className={styles.kpiValue} style={{ color: 'var(--wa-info-dark)' }}>
              {commandKpis.syncUnverified}
            </span>
            <span className={styles.kpiHint}>Confirm Coursera sync before stall note</span>
          </div>
        </section>

        {/* Compact runbook bar */}
        <div className={styles.runbookBar}>
          <BookOpen size={15} aria-hidden="true" className={styles.runbookIcon} />
          <p className={styles.runbookText}>
            <strong>Command workflow:</strong> Filter <strong>Only unacknowledged</strong>, pick a row to open the{' '}
            <strong>AI Counselor Co-Pilot</strong>, review verified evidence, then approve &amp; send explicitly.{' '}
            <strong>Counted here:</strong> {RISK_ALERT_REASON.definition} &mdash; the same &ldquo;{RISK_ALERT_REASON.label}&rdquo; rule Today uses.
          </p>
        </div>

        {/* Compact toolbar + horizontal scrollable chips on <768px */}
        <div className={styles.toolbar}>
          <div className={styles.toolbarRow}>
            <label htmlFor="at-risk-search" className="sr-only">
              Search at-risk members
            </label>
            <input
              id="at-risk-search"
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by name or email…"
              className={`wa-kit-focus ${styles.searchInput}`}
            />
            {programOptions.length > 0 && (
              <select
                aria-label="Program"
                value={programFilter}
                onChange={(e) => setProgramFilter(e.target.value)}
                className={`wa-kit-focus ${styles.programSelect}`}
              >
                <option value="all">All programs</option>
                {programOptions.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            )}
            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexShrink: 0 }}>
              <SortModeButton
                active={sortMode === 'risk'}
                onClick={() => setSortMode('risk')}
                title="Highest severity first (Critical → Low), then score, most recently updated saved case, and case ID."
              >
                Severity ↑
              </SortModeButton>
              <SortModeButton
                active={sortMode === 'last_activity'}
                onClick={() => setSortMode('last_activity')}
                title="Members with the oldest activity signal first—use mid-week to catch quiet accounts."
              >
                Oldest activity
              </SortModeButton>
            </div>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                minHeight: 44,
                fontSize: 13,
                fontWeight: 600,
                cursor: 'pointer',
                userSelect: 'none',
                color: 'var(--wa-text)',
                whiteSpace: 'nowrap',
                flexShrink: 0}}
              title="Limits the list to alerts still in Open status—fastest way to see who still needs a first touch."
            >
              <input
                type="checkbox"
                checked={unacknowledgedOnly}
                onChange={(e) => setUnacknowledgedOnly(e.target.checked)}
                className={styles.inlineCheckbox}
              />
              Only unacknowledged
            </label>
          </div>

          {/* Severity + status chips (horizontally scrollable on <768px) */}
          <div className={styles.chipScroller} role="region" aria-label="Filter chips">
            <div className={styles.chipGroup}>
              {RISK_LEVEL_ORDER.map((level) => (
                <FilterChip
                  key={level}
                  active={severityFilter === level}
                  color={RISK_CONFIG[level].color}
                  icon={RISK_CONFIG[level].icon}
                  label={`${RISK_CONFIG[level].label} · ${severityCounts[level]}`}
                  title={SEVERITY_TOOLTIP[level]}
                  onClick={() => setSeverityFilter((prev) => (prev === level ? 'all' : level))}
                />
              ))}
            </div>
            <div className={styles.chipGroup}>
              {(['open', 'acknowledged', 'resolved'] as const).map((s) => (
                <FilterChip
                  key={s}
                  active={statusFilter === s}
                  tone={STATUS_TONE[s]}
                  label={`${STATUS_LABEL[s]} · ${statusCounts[s]}`}
                  title={STATUS_TOOLTIP[s]}
                  onClick={() => setStatusFilter((prev) => (prev === s ? 'all' : s))}
                />
              ))}
            </div>
          </div>

          {/* Active filter chips */}
          {hasActiveFilters && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
              <span style={{ fontSize: 13, color: 'var(--wa-muted)', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Filter size={11} />
                Filters:
              </span>
              {severityFilter !== 'all' && (
                <FilterTag label={`Severity: ${RISK_CONFIG[severityFilter].label}`} onRemove={() => setSeverityFilter('all')} />
              )}
              {statusFilter !== 'all' && (
                <FilterTag label={`Status: ${STATUS_LABEL[statusFilter]}`} onRemove={() => setStatusFilter('all')} />
              )}
              {programFilter !== 'all' && (
                <FilterTag label={`Program: ${programFilter}`} onRemove={() => setProgramFilter('all')} />
              )}
              {unacknowledgedOnly && <FilterTag label="Only open alerts" onRemove={() => setUnacknowledgedOnly(false)} />}
              <button type="button" className="btn btn-ghost btn-sm" onClick={clearAllFilters} style={{ fontSize: 13, minHeight: 44 }}>
                Clear all
              </button>
            </div>
          )}
        </div>

        {/* Bulk actions */}
        {selectedIds.size > 0 && (
          // The bar sits above the list, so on a phone it scrolled away as soon
          // as a row further down was ticked. Below md it pins under the
          // workspace header (sticky, not fixed: it stays in the flow above the
          // list and never competes with the bottom nav); from md up the list
          // fits the screen and it stays static. The accent tint is layered on
          // the surface so rows scrolling underneath never show through.
          <div
            className="wa-kit-card wa-kit-card--sm wa-sticky wa-z-20 wa-top-[var(--workspace-top-offset,0px)] md:wa-static"
            data-testid="at-risk-bulk-bar"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 8,
              background: 'linear-gradient(var(--wa-accent-soft), var(--wa-accent-soft)), var(--wa-surface)',
              borderColor: 'transparent'}}
          >
            <span role="status" style={{ fontSize: 13, fontWeight: 700, color: 'var(--wa-text)' }}>
              {selectedIds.size} selected
              {openSelectedCount !== selectedIds.size ? (
                <span style={{ fontWeight: 500, opacity: 0.85 }}> · {openSelectedCount} open</span>
              ) : null}
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={bulkActionLoading || openSelectedCount === 0}
                title={
                  openSelectedCount === 0
                    ? 'Select rows that are still Open'
                    : 'Marks selected Open alerts as Acknowledged after you have actually contacted those members'
                }
                onClick={bulkAcknowledge}
              >
                {bulkActionLoading ? (
                  <>
                    <PortalInlineSpinner size={14} style={{ marginRight: 6, verticalAlign: 'middle' }} />
                    Working…
                  </>
                ) : (
                  <>
                    <Check size={14} style={{ marginRight: 6, verticalAlign: 'middle' }} />
                    Acknowledge ({openSelectedCount})
                  </>
                )}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelectedIds(new Set())}>
                Clear
              </button>
            </div>
          </div>
        )}

        {actionNotice && (
          <p role="status" style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--wa-success-dark)' }}>
            {actionNotice}
          </p>
        )}

        {actionError && (
          <p role="alert" style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--wa-accent)' }}>
            {actionError}
          </p>
        )}

        {/* Results header. Not "Needs attention": CounselorWorkspace already
            renders that h2 above this dashboard, so it would repeat. */}
        <SectionHeader
          title="At-risk cases"
          goal={`Showing ${filteredMembers.length} member${filteredMembers.length === 1 ? '' : 's'}${loading ? ' · Refreshing…' : ''}`}
          action={
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              {filteredMembers.length > 0 ? (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer', color: 'var(--wa-muted)' }}>
                  <input
                    type="checkbox"
                    aria-label="Select all visible"
                    checked={allSelectedOnPage}
                    onChange={toggleSelectAll}
                    className={styles.inlineCheckbox}
                  />
                  Select all visible
                </label>
              ) : null}
              {onRefresh ? (
                <button
                  type="button"
                  className="btn btn-muted btn-sm"
                  onClick={onRefresh}
                  disabled={loading}
                  aria-label="Refresh at-risk members"
                  title="Reload saved cases from the server"
                  style={{ fontSize: 13, padding: '5px 10px' }}
                >
                  <RotateCcw size={13} style={{ marginRight: 6, verticalAlign: 'middle' }} />
                  {loading ? 'Refreshing…' : 'Refresh'}
                </button>
              ) : null}
            </div>
          }
        />

        {error ? (
          <p role="alert" style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--wa-accent)' }}>
            {error} Showing the last list we loaded.
          </p>
        ) : null}

        {/* Hero list */}
        {localMembers.length === 0 ? (
          // Zero saved cases is the goal: `clear` (ok). The attention model's
          // own words for the rule are interpolated so this page and Today agree.
          <KitEmptyState
            framed
            kind="clear"
            data-testid="at-risk-clear"
            title={tEmpty('counselor.atRiskClear.title')}
            description={tEmpty('counselor.atRiskClear.body', {
              reason: RISK_ALERT_REASON.label.toLowerCase(),
              definition: RISK_ALERT_REASON.definition.toLowerCase(),
            })}
            icon={<ShieldCheck size={13} aria-hidden="true" />}
            primaryAction={{ label: tEmpty('counselor.atRiskClear.action'), href: '/counselor' }}
            secondaryAction={{ label: tEmpty('counselor.atRiskClear.secondary'), href: '/counselor/students' }}
          />
        ) : filteredMembers.length === 0 ? (
          <KitEmptyState
            framed
            kind="filtered"
            data-testid="at-risk-filtered"
            title={tEmpty('counselor.atRiskFiltered.title')}
            description={tEmpty('counselor.atRiskFiltered.body')}
            icon={<Filter size={13} aria-hidden="true" />}
            primaryAction={{ label: tEmpty('counselor.atRiskFiltered.action'), onClick: clearAllFilters }}
          />
        ) : (
          <div className={styles.splitWorkspace}>
            <div data-kit-list="" style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', minWidth: 0 }}>
              <div className={styles.queueColumn} aria-label="Signal-verified caseload queue">
                {filteredMembers
                  .slice(
                    (Math.min(queuePage, Math.max(1, Math.ceil(filteredMembers.length / AT_RISK_PAGE_SIZE))) - 1) * AT_RISK_PAGE_SIZE,
                    Math.min(queuePage, Math.max(1, Math.ceil(filteredMembers.length / AT_RISK_PAGE_SIZE))) * AT_RISK_PAGE_SIZE,
                  )
                  .map((row) => (
                  <RiskRow
                    locale={locale}
                    returnTo={returnTo}
                    key={row.alertId}
                    row={row}
                    selected={selectedIds.has(row.alertId)}
                    isActiveInDrawer={activeMember?.alertId === row.alertId}
                    onToggleSelect={() => toggleSelectOne(row.alertId)}
                    onFocusRow={() => selectActiveMember(row.alertId)}
                    onOpenDetail={() => setDetailMember(row)}
                    onAcknowledge={() => updateStatus(row.alertId, 'acknowledged')}
                    onResolve={() => updateStatus(row.alertId, 'resolved')}
                    onHitlAction={onHitlAction && row.pendingHitlOutreach ? (action) => runHitlAction(row.alertId, action, row.pendingHitlOutreach!.queueId) : undefined}
                    onDraftWithAi={() => void requestCopilotDraft(row, 'auto')}
                    draftLoading={draftLoading && activeMember?.alertId === row.alertId}
                    acting={actingIds.has(row.alertId)}
                  />
                ))}
              </div>
              <KitTablePager
                pagination={{
                  page: Math.min(queuePage, Math.max(1, Math.ceil(filteredMembers.length / AT_RISK_PAGE_SIZE))),
                  pageSize: AT_RISK_PAGE_SIZE,
                  totalItems: filteredMembers.length,
                  onChange: setQueuePage,
                  label: 'At-risk cases pagination',
                }}
              />
            </div>

            {activeMember ? (
              <aside
                ref={drawerRef}
                data-testid="ai-outreach-draft-panel"
                aria-label="AI Counselor Co-Pilot Outreach Drawer"
                className={styles.copilotDrawer}
              >
                <div className={styles.drawerHeader}>
                  <div className={styles.drawerHeaderTop}>
                    <h3 className={styles.drawerTitle}>
                      <Sparkles size={15} aria-hidden="true" style={{ color: 'var(--wa-accent)' }} />
                      AI Counselor Co-Pilot
                    </h3>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {activeDraftMatches && draftSource ? (
                        <StatusTag tone={draftSource === 'ai' ? 'info' : 'muted'}>
                          {draftSource === 'ai' ? 'AI Draft' : 'Template'}
                        </StatusTag>
                      ) : null}
                      {activeDraftMatches && draftMode ? (
                        <StatusTag tone="warn">{draftMode.replace(/_/g, ' ')}</StatusTag>
                      ) : null}
                    </div>
                  </div>
                  <p className={styles.drawerMemberLine}>
                    <strong style={{ color: 'var(--wa-text)' }}>{activeMember.name}</strong>
                    {' · '}
                    {activeMember.enrolledProgram ? programDisplayTitle(activeMember.enrolledProgram) : 'Not enrolled'}
                    {' · '}
                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>Risk {activeMember.score}</span>
                  </p>
                </div>

                <div className={styles.drawerBody}>
                  {draftLoading && activeDraftMatches ? (
                    <div style={{ fontSize: 13, color: 'var(--wa-muted)', display: 'flex', alignItems: 'center', gap: 8 }}>
                      <PortalInlineSpinner size={14} />
                      Drafting from verified signals…
                    </div>
                  ) : null}

                  {draftError && activeDraftMatches ? (
                    <div role="alert" style={{ fontSize: 13, color: 'var(--wa-danger-text)', fontWeight: 600 }}>
                      {draftError}
                    </div>
                  ) : null}

                  {draftSentMessage && activeDraftMatches ? (
                    <div role="status" style={{ fontSize: 13, color: 'var(--wa-success-dark)', fontWeight: 600 }}>
                      {draftSentMessage}
                    </div>
                  ) : null}

                  {!activeDraftMatches || (!draftLoading && !draftBody) ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <p style={{ margin: 0, fontSize: 13, color: 'var(--wa-muted)', lineHeight: 1.45 }}>
                        Generate an evidence-backed outreach draft for <strong style={{ color: 'var(--wa-text)' }}>{activeMember.name}</strong>. Nothing is sent until you review and click <strong>Approve &amp; Send</strong>.
                      </p>
                      {activeMember.factors.length > 0 ? (
                        <ul className={styles.evidenceList} aria-label="Active risk signals">
                          {activeMember.factors.map((f) => (
                            <li key={f.name} className={styles.evidenceItem}>
                              <span className={styles.evidenceBullet} aria-hidden="true" />
                              <span>{f.description}</span>
                            </li>
                          ))}
                        </ul>
                      ) : null}
                      <div>
                        <button
                          type="button"
                          className={styles.primaryApproveBtn}
                          onClick={() => void requestCopilotDraft(activeMember, 'auto')}
                        >
                          <Sparkles size={14} aria-hidden="true" />
                          Draft with AI
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {activeDraftMatches && !draftLoading && draftBody ? (
                    <>
                      {draftEvidence.length > 0 ? (
                        <ul className={styles.evidenceList} aria-label="Verified evidence used">
                          {draftEvidence.map((item, idx) => (
                            <li key={`${idx}-${item}`} className={styles.evidenceItem}>
                              <span className={styles.evidenceBullet} aria-hidden="true" />
                              <span>{item}</span>
                            </li>
                          ))}
                        </ul>
                      ) : null}

                      {draftNote ? (
                        <div
                          style={{
                            fontSize: 13,
                            padding: '8px 10px',
                            borderRadius: 'var(--wa-radius-sm)',
                            background: 'var(--wa-gold-soft)',
                            color: 'var(--wa-gold-dark)',
                          }}
                        >
                          <strong>Counselor-only note:</strong> {draftNote}
                        </div>
                      ) : null}

                      <p className={styles.attributionCaption}>
                        Signed as: <strong style={{ color: 'var(--wa-text)' }}>{draftAttribution}</strong> · Never auto-sent
                      </p>

                      <label className={styles.fieldLabel}>
                        Subject
                        <input
                          type="text"
                          value={draftSubject}
                          onChange={(e) => setDraftSubject(e.target.value)}
                          className={`wa-kit-focus ${styles.fieldInput}`}
                        />
                      </label>

                      <label className={styles.fieldLabel}>
                        Message body
                        <textarea
                          rows={6}
                          value={draftBody}
                          onChange={(e) => setDraftBody(e.target.value)}
                          className={`wa-kit-focus ${styles.fieldTextarea}`}
                        />
                      </label>
                    </>
                  ) : null}
                </div>

                <div className={styles.drawerFooter}>
                  <button
                    type="button"
                    className={`${styles.primaryApproveBtn} wa-kit-focus`}
                    disabled={!activeDraftMatches || !draftBody.trim() || draftLoading || draftSending}
                    onClick={() => void handleApproveAndSendDraft()}
                    title="Send the edited message explicitly to the learner's counselor message thread"
                  >
                    {draftSending ? <PortalInlineSpinner size={14} /> : <Send size={14} aria-hidden="true" />}
                    Approve &amp; Send
                  </button>
                  <button
                    type="button"
                    className={`btn btn-outline btn-sm wa-kit-focus ${styles.actionBtn}`}
                    disabled={draftLoading}
                    onClick={() => void requestCopilotDraft(activeMember, 'momentum')}
                    title="Re-draft with a positive momentum tone"
                  >
                    Switch to Momentum
                  </button>
                  {onHitlAction && activeMember.pendingHitlOutreach ? (
                    <button
                      type="button"
                      className={`btn btn-muted btn-sm wa-kit-focus ${styles.actionBtn}`}
                      disabled={actingIds.has(activeMember.alertId)}
                      onClick={() => void runHitlAction(activeMember.alertId, 'snooze_outreach', activeMember.pendingHitlOutreach!.queueId)}
                      title="Snooze outreach for 7 days without emailing the learner"
                    >
                      Snooze 7d
                    </button>
                  ) : null}
                  {activeDraftMatches && draftBody ? (
                    <button
                      type="button"
                      className={`btn btn-ghost btn-sm wa-kit-focus ${styles.actionBtn}`}
                      onClick={() => void handleCopyCopilotDraft()}
                      style={{ marginLeft: 'auto' }}
                    >
                      <Copy size={13} aria-hidden="true" />
                      {draftCopied ? 'Copied' : 'Copy'}
                    </button>
                  ) : null}
                </div>
              </aside>
            ) : null}
          </div>
        )}

        {/* Detail Modal — always mounted; `member={null}` closes it so the
            kit dialog can hand focus back to the row that opened it. */}
        <AtRiskDetailModal
          member={detailMember}
          onClose={() => setDetailMember(null)}
          onStatusChange={handleStatusChange}
        />
      </div>
    </DesignSurface>
  );
}

// ─── Data-fetching container (the real /counselor/at-risk route) ──────────

export interface AtRiskDashboardProps {
  /** Saved cases loaded on the server by lib/counselor/atRiskPageData; the first paint needs no client fetch. */
  initialMembers: AtRiskMember[];
  /** Plain-language message when the server load failed; the view offers Try again. */
  initialError?: string | null;
}

async function patchAlertStatus(alertId: string, status: 'acknowledged' | 'resolved' | 'escalated'): Promise<Response> {
  return fetchWithTimeout(
    '/api/admin/members/at-risk',
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alertId, status }),
    },
    AT_RISK_REQUEST_TIMEOUT_MS,
  );
}

export default function AtRiskDashboard({ initialMembers, initialError = null }: AtRiskDashboardProps) {
  const [members, setMembers] = useState<AtRiskMember[]>(initialMembers);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  // Refresh / retry only. The first render already has the server's rows,
  // so there is no mount-time fetch and nothing to hang on.
  const fetchData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      params.set('limit', '100');
      // Always fetch with threshold 0 so we get all risk levels; filter client-side by severity/status.
      params.set('threshold', '0');

      const res = await fetchWithTimeout(`/api/admin/members/at-risk?${params.toString()}`, {}, AT_RISK_REQUEST_TIMEOUT_MS);
      if (!res.ok) {
        throw new Error(await readMemberRequestFailure(res));
      }
      const data = (await res.json()) as ApiResponse;
      setMembers(data.results.map(toAtRiskMemberRow));
    } catch (err) {
      console.error('[at-risk-dashboard] refresh failed', err);
      setError(err instanceof Error && err.message.trim() && !isTransportFailure(err) ? err.message : describeMemberRequestException(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const updateStatus = useCallback(async (alertId: string, status: 'acknowledged' | 'resolved' | 'escalated') => {
    let res: Response;
    try {
      res = await patchAlertStatus(alertId, status);
    } catch (err) {
      throw new Error(describeMemberRequestException(err));
    }
    if (!res.ok) {
      throw new Error(await readMemberRequestFailure(res));
    }
    setMembers((prev) => prev.map((m) => (m.alertId === alertId ? { ...m, status } : m)));
  }, []);

  const bulkAcknowledge = useCallback(
    async (alertIds: string[]): Promise<{ failed: number; total: number }> => {
      const results = await Promise.all(
        alertIds.map((alertId) => patchAlertStatus(alertId, 'acknowledged').catch(() => null)),
      );
      const failed = results.filter((r) => !r || !r.ok).length;
      await fetchData();
      return { failed, total: alertIds.length };
    },
    [fetchData],
  );

  const handleHitlAction = useCallback(
    async (alertId: string, action: HitlOutreachUiAction, queueId: string): Promise<{ message: string; outcome: string }> => {
      let res: Response;
      try {
        res = await fetchWithTimeout(
          '/api/admin/members/at-risk',
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ alertId, hitlAction: action, queueId }),
          },
          AT_RISK_REQUEST_TIMEOUT_MS,
        );
      } catch (err) {
        throw new Error(describeMemberRequestException(err));
      }
      if (!res.ok) {
        throw new Error(await readMemberRequestFailure(res));
      }
      const data = (await res.json()) as { hitl?: { message?: string; outcome?: string } };
      return {
        message: data.hitl?.message ?? 'Outreach action saved.',
        outcome: data.hitl?.outcome ?? 'acknowledged',
      };
    },
    [],
  );

  return (
    <AtRiskDashboardView
      members={members}
      loading={loading}
      error={error}
      onRetry={fetchData}
      onRefresh={fetchData}
      onUpdateStatus={updateStatus}
      onBulkAcknowledge={bulkAcknowledge}
      onHitlAction={handleHitlAction}
    />
  );
}

/** A dropped connection, a timeout or a non-JSON answer: the message is a browser internal, not for counselors. */
function isTransportFailure(err: Error): boolean {
  return err instanceof TypeError || err instanceof SyntaxError || err.name === 'AbortError' || err.name === 'TimeoutError';
}

// ─── Sub-components ─────────────────────────────────────────────────────────

function SortModeButton({
  active,
  onClick,
  title: tooltip,
  children}: {
  active: boolean;
  onClick: () => void;
  title?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={tooltip}
      className={active ? 'btn btn-primary btn-sm' : 'btn btn-muted btn-sm'}
      style={{ fontSize: 13, padding: '6px 10px', whiteSpace: 'nowrap' }}
    >
      {children}
    </button>
  );
}

function FilterChip({
  active,
  color,
  tone,
  icon: Icon,
  label,
  title,
  onClick}: {
  active: boolean;
  color?: KitColor;
  tone?: KitTone;
  icon?: LucideIcon;
  label: string;
  title: string;
  onClick: () => void;
}) {
  // Severity chips carry an explicit KitColor; status chips reuse the
  // StatusTag tone→color mapping so "Open" reads the same everywhere.
  // TONE_COLOR is the fill hue (border, tint); the label reads TONE_TEXT below,
  // because --wa-success / --wa-gold / --wa-info are fill colours (3.1–4.3:1
  // as 13px text), not text colours.
  const TONE_COLOR: Record<KitTone, string> = {
    ok: 'var(--wa-success)',
    warn: 'var(--wa-gold)',
    alert: 'var(--wa-accent)',
    danger: 'var(--wa-danger)',
    info: 'var(--wa-info)',
    muted: 'var(--wa-muted)'};
  // The label reads the text twin of the tone (--wa-gold-dark, --wa-info-dark,
  // --wa-success-dark, --wa-danger-text ...): the fill hues measured 3.2–4.3:1
  // for 13px text on --wa-bg (scout M6). Border and active tint keep the tone.
  const TONE_TEXT: Record<KitTone, string> = {
    ok: 'var(--wa-success-dark)',
    warn: 'var(--wa-gold-dark)',
    alert: 'var(--wa-accent-text)',
    danger: 'var(--wa-danger-text)',
    info: 'var(--wa-info-dark)',
    muted: 'var(--wa-muted)'};
  // Active fill: the tone's soft tint (the kit tag backgrounds), which the
  // text twins are tuned against. A 14% color-mix of the fill hue left
  // --wa-success-dark at 4.28:1 on the active "Low" chip.
  const SOFT_BG: Partial<Record<KitColor | KitTone, string>> = {
    accent: 'var(--wa-accent-soft)',
    accentDark: 'var(--wa-accent-soft)',
    gold: 'var(--wa-gold-soft)',
    info: 'var(--wa-info-soft)',
    success: 'var(--wa-success-soft)',
    ok: 'var(--wa-success-soft)',
    warn: 'var(--wa-gold-soft)',
    alert: 'var(--wa-accent-soft)',
    danger: 'var(--wa-danger-soft)'};
  const c = color ? colorVar(color) : tone ? TONE_COLOR[tone] : 'var(--wa-text)';
  const text = color ? textColorVar(color) : tone ? TONE_TEXT[tone] : 'var(--wa-text)';
  const activeBg = SOFT_BG[color ?? tone ?? 'text'] ?? `color-mix(in srgb, ${c} 14%, transparent)`;
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-pressed={active}
      className="wa-kit-focus"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        minHeight: 44,
        padding: '6px 12px',
        borderRadius: 999,
        fontSize: 13,
        fontWeight: 700,
        cursor: 'pointer',
        border: `1.5px solid ${active ? c : 'transparent'}`,
        background: active ? activeBg : 'var(--wa-bg)',
        color: text}}
    >
      {Icon ? <Icon size={13} /> : null}
      {label}
    </button>
  );
}

function FilterTag({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '4px 10px',
        borderRadius: 999,
        fontSize: 13,
        fontWeight: 600,
        background: 'var(--wa-border)',
        color: 'var(--wa-text)'}}
    >
      {label}
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove ${label} filter`}
        style={{ background: 'none', border: 'none', padding: 0, margin: 0, cursor: 'pointer', color: 'inherit', fontSize: 13, lineHeight: 1 }}
      >
        ×
      </button>
    </span>
  );
}

function FactorChips({ factors }: { factors: AtRiskFactor[] }) {
  if (factors.length === 0) return null;
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
      {factors.map((f) => (
        <span
          key={f.name}
          title={`${f.description} (weight ${f.weight}).`}
          style={{
            fontSize: 13,
            padding: '3px 9px',
            borderRadius: 999,
            background: 'var(--wa-border)',
            color: 'var(--wa-muted-strong)',
            fontWeight: 600}}
        >
          {f.description}
        </span>
      ))}
    </div>
  );
}

function RiskRow({
  locale,
  returnTo,
  row,
  selected,
  isActiveInDrawer,
  onToggleSelect,
  onFocusRow,
  onOpenDetail,
  onAcknowledge,
  onResolve,
  onHitlAction,
  onDraftWithAi,
  draftLoading,
  acting}: {
  locale: string;
  returnTo: string;
  row: AtRiskMember;
  selected: boolean;
  isActiveInDrawer: boolean;
  onToggleSelect: () => void;
  onFocusRow: () => void;
  onOpenDetail: () => void;
  onAcknowledge: () => void;
  onResolve: () => void;
  onHitlAction?: (action: HitlOutreachUiAction) => void;
  onDraftWithAi: () => void;
  draftLoading: boolean;
  acting: boolean;
}) {
  const cfg = RISK_CONFIG[row.riskLevel];
  const c = colorVar(cfg.color);
  const Icon = cfg.icon;

  return (
    <div
      className={`${styles.queueRow} ${isActiveInDrawer ? styles.queueRowActive : ''} ${selected ? styles.queueRowSelected : ''}`}
      data-active={isActiveInDrawer ? 'true' : undefined}
      onClick={(e) => {
        const target = e.target as HTMLElement;
        if (target.closest('button, a, input, label')) return;
        onFocusRow();
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <label className={`${styles.checkboxTarget} ${styles.checkboxIconTarget}`}>
          <input
            type="checkbox"
            aria-label={`Select ${row.name}`}
            checked={selected}
            onChange={onToggleSelect}
          />
        </label>
        <div
          aria-hidden
          style={{
            width: 34,
            height: 34,
            borderRadius: 8,
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: `color-mix(in srgb, ${c} 14%, transparent)`,
            color: c}}
        >
          <Icon size={16} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => {
                onFocusRow();
                onOpenDetail();
              }}
              style={{ fontWeight: 700, fontSize: 14, color: 'var(--wa-text)', background: 'none', border: 'none', padding: 0, cursor: 'pointer', textAlign: 'left' }}
            >
              {row.name}
            </button>
            <span title={SEVERITY_TOOLTIP[row.riskLevel]} style={{ fontSize: 13, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em', color: textColorVar(cfg.color) }}>
              {cfg.label}
            </span>
            <StatusTag tone={STATUS_TONE[row.status]}>{STATUS_LABEL[row.status]}</StatusTag>
            <span
              title={RISK_ALERT_REASON.definition}
              aria-label={`${RISK_ALERT_REASON.label}: ${RISK_ALERT_REASON.definition}`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 13,
                fontWeight: 600,
                padding: '2px 8px',
                borderRadius: 999,
                background: 'var(--wa-accent-soft)',
                color: 'var(--wa-accent-text)'}}
            >
              {RISK_ALERT_REASON.label}
            </span>
          </div>
          <div style={{ fontSize: 13, color: 'var(--wa-muted)', marginTop: 2 }}>
            {row.email}
            {row.phone ? ` · ${row.phone}` : ''}
          </div>
          <div style={{ fontSize: 13, color: 'var(--wa-muted)', marginTop: 4 }}>
            {row.enrolledProgram ? programDisplayTitle(row.enrolledProgram) : 'Not enrolled'} · {row.lastActivityAt ? `last activity ${formatDate(row.lastActivityAt, isAppLocale(locale) ? locale : DEFAULT_LOCALE)}` : 'No activity recorded'}
          </div>
          <FactorChips factors={row.factors} />
          {row.pendingHitlOutreach ? (
            <div
              data-testid="hitl-pending-banner"
              style={{
                marginTop: 8,
                padding: '6px 10px',
                borderRadius: 'var(--wa-radius-sm)',
                background: 'var(--wa-gold-soft)',
                color: 'var(--wa-gold-dark)',
                fontSize: 13,
                fontWeight: 600,
              }}
            >
              {row.pendingHitlOutreach.verdict === 'sync_unverified'
                ? 'Activity could not be verified. No email was sent. Approve again to recheck activity before sending.'
                : row.pendingHitlOutreach.verdict === 'making_progress'
                  ? 'Recent activity found. No email was sent. Review the case before sending a check-in.'
                  : `Outreach review pending (${row.pendingHitlOutreach.daysSinceAnyActivity}d verified idle) — choose Approve Stall Email, Send Momentum Check-In, Snooze, or Dismiss.`}
            </div>
          ) : null}
        </div>
        <ScoreBadge score={row.score} />
      </div>

      <div className={styles.rowActions}>
        {onHitlAction && row.pendingHitlOutreach ? (
          <>
            <button
              type="button"
              className={`btn btn-primary btn-sm ${styles.actionBtn}`}
              disabled={acting}
              onClick={() => onHitlAction('approve_stall_email')}
              title="Re-checks live Coursera and portal activity before sending; automatically downgrades to momentum check-in if learner is active."
            >
              Approve stall email
            </button>
            <button
              type="button"
              className={`btn btn-outline btn-sm ${styles.actionBtn}`}
              disabled={acting}
              onClick={() => onHitlAction('send_momentum_email')}
              title="Send a positive momentum check-in email instead of a stall email"
            >
              Send momentum check-in
            </button>
            <button
              type="button"
              className={`btn btn-muted btn-sm ${styles.actionBtn}`}
              disabled={acting}
              onClick={() => onHitlAction('snooze_outreach')}
              title="Snooze outreach for 7 days without emailing the learner"
            >
              Snooze 7d
            </button>
            <button
              type="button"
              className={`btn btn-muted btn-sm ${styles.actionBtn}`}
              disabled={acting}
              onClick={() => onHitlAction('dismiss_outreach')}
              title="Dismiss outreach review and resolve this alert without emailing"
            >
              Dismiss
            </button>
          </>
        ) : null}
        {row.status === 'open' && (
          <button
            type="button"
            className={`btn btn-muted btn-sm ${styles.actionBtn}`}
            disabled={acting}
            onClick={onAcknowledge}
            title="Mark that you have started outreach or taken ownership"
          >
            {acting ? <PortalInlineSpinner size={12} /> : 'Ack'}
          </button>
        )}
        {row.status !== 'resolved' && (
          <button
            type="button"
            className={`btn btn-primary btn-sm ${styles.actionBtn}`}
            disabled={acting}
            onClick={onResolve}
            title="Close this alert when risk is cleared, member is placed/exited, or outcome documented"
          >
            {acting ? <PortalInlineSpinner size={12} /> : 'Resolve'}
          </button>
        )}
        <PortalRecordLink
          returnTo={returnTo}
          href={`/counselor/students/${encodeURIComponent(row.userId)}#counselor-member-messages`}
          className={`btn btn-outline btn-sm ${styles.actionBtn}`}
          title="Open the counselor message thread with this member"
        >
          <MessageSquare size={12} aria-hidden="true" />
          Message
        </PortalRecordLink>
        <button
          type="button"
          className={`btn btn-outline btn-sm ${styles.actionBtn}`}
          disabled={draftLoading}
          onClick={onDraftWithAi}
          title="Generate an editable outreach draft in the AI Counselor Co-Pilot drawer"
        >
          {draftLoading ? <PortalInlineSpinner size={12} /> : <Sparkles size={13} aria-hidden="true" />}
          Draft with AI
        </button>
        <PortalRecordLink
          returnTo={returnTo}
          href={`/counselor/students/${row.userId}`}
          className={`btn btn-outline btn-sm ${styles.actionBtn}`}
          title="Counselor student profile and history"
        >
          View
        </PortalRecordLink>
      </div>
    </div>
  );
}
