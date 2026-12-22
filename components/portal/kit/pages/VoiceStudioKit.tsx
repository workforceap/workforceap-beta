'use client';

/**
 * VoiceStudioKit — Voice AI + AI Career Tools hub (HIGHEST-PRIORITY page).
 *
 * Faithful port of docs/mockups/workforceap-voice-studio.html onto the portal
 * design kit (warm surface + tokens + wa-kit-* + wa- utilities + lucide icons),
 * with shared primitives from @astryxdesign/core (SegmentedControl, Card,
 * Button, Token, StatusDot) for tabs, badges, and actions.
 *
 * Four tabs, switched in local state:
 *   coaches  → Voice Coaches hub        (default)
 *   session  → Live Voice Session       (dark panel, animated mic orb)
 *   studio   → Resume Studio · Beta     (Career Studio: score + issues + rewrite)
 *   toolkit  → AI Career Toolkit        (3-stage path + scannable directory rows)
 *              Columns follow available content width; stage copy and complete
 *              tool descriptions stay clear of connectors and status tags.
 *
 * The "Mock Interview" coach card and the Live Session tab button both switch to
 * the `session` tab. Page chrome is PageOpener + SegmentedControl on the shared
 * `--wa-bg-wave` wash (same as other member kits). Live-session panels stay dark
 * on purpose (`--wa-sidebar-*` / session tokens — not a second app header).
 * Workspace tabs precede task shortcuts; preparation guidance stays available
 * in a native disclosure so the phone view reaches the actual choices quickly.
 * Text-bearing Resume Studio gradients use fixed deep hero colors so their
 * foregrounds stay readable independently of the selected app theme.
 *
 * Animations (orb pulse, expanding rings, equalizer) are gated behind
 * prefers-reduced-motion: reduce. Focus rings use wa-kit-focus where on light
 * backgrounds; dark panels use a self-contained dark focus ring class.
 *
 * Failed resume reads show a retry notice without resetting the selected tab.
 * Suppressed audit reads never claim the member has no resume.
 * Spec: docs/PORTING_GUIDE.md
 */
import { useState, useEffect, useRef, useCallback } from 'react';
import { RESUME_COACH_DATA_USE_NOTICE } from '@/lib/ai/resumeCoachDataContract';
import { VOICE_PROVIDER_NOTICE, VOICE_TRANSCRIPT_SAVED_NOTICE } from '@/lib/ai/voiceDataUse';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Card } from '@astryxdesign/core/Card';
import { Button } from '@astryxdesign/core/Button';
import { Token } from '@astryxdesign/core/Token';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import {
  Mic,
  MicOff,
  AudioLines,
  Sparkles,
  Target,
  Headphones,
  Headset,
  Briefcase,
  Zap,
  FileText,
  MailOpen,
  CheckCircle2,
  Search,
  Network,
  Route,
  Linkedin,
  UserPen,
  MessagesSquare,
  Scale,
  Clock,
  PhoneOff,
  Captions,
  ArrowRight,
  Upload,
  Play,
  FlaskConical,
  AlertTriangle,
  ChevronRight,
  type LucideIcon,
} from 'lucide-react';
import type { Conversation } from '@elevenlabs/client';
import { requestVoiceSession } from '@/lib/portal/requestVoiceSession';
import { DesignSurface } from '../DesignSurface';
import { PageOpener } from '../PageOpener';
import { KitEmptyState } from '../KitEmptyState';
import { StatusTag } from '../StatusTag';
import { VoiceOrb } from '../VoiceOrb';
import { KitLinkButton } from '@/components/portal/kit/KitLinkButton';
import workspaceStyles from '@/components/portal/MemberWorkspace.module.css';
import styles from './VoiceStudio.module.css';
import { ResumeLoadNotice } from '@/components/portal/ResumeLoadNotice';
import type { MemberResumeLoadStatus } from '@/lib/member/getMemberResumePlainText';

type StudioTab = 'coaches' | 'session' | 'studio' | 'toolkit';
export type VoiceStudioAgentKey = 'readiness' | 'resume' | 'mock' | 'counselor' | 'business';
export const VOICE_STUDIO_AGENT_KEYS: VoiceStudioAgentKey[] = ['readiness', 'resume', 'mock', 'counselor', 'business'];

type StudioSelection = { tab: StudioTab; agentKey?: VoiceStudioAgentKey };
type StudioRoute = StudioSelection & { query: string };
type StudioNavigationState = {
  selection: StudioSelection;
  received: StudioRoute;
  pending: StudioRoute[];
};

/**
 * Config for a voice agent that the Live Session tab can run. Each voice coach
 * card picks one of these and switches to the session tab, so every agent uses
 * the same live-session experience instead of navigating to a separate page.
 */
export type SessionAgentConfig = {
  label: string;
  /** POST endpoint that mints the ElevenLabs signed URL. */
  endpoint: string;
  /** JSON body for the endpoint (e.g. interview role/type). */
  payload?: Record<string, unknown>;
  accent: string;
  accentDark: string;
  /** Solid button fill that pairs with `--wa-on-hero` in both themes (see AGENT_ACCENT). */
  solid: string;
  /**
   * When true, the idle state asks the member for a target role + interview
   * type before starting (used by Mock Interview), and merges them into the
   * POST payload as `{ role, interviewType }`.
   */
  askRole?: boolean;
  /** Disclosure shown before the session starts. */
  dataUseNotice: string;
  /** Where the finished transcript goes: the endpoint this coach's own page uses. */
  saveEndpoint?: string;
};

const SAVED_SESSION_NOTICE = `${VOICE_PROVIDER_NOTICE} ${VOICE_TRANSCRIPT_SAVED_NOTICE}`;

const LILLEY_DATA_USE_NOTICE =
  `ElevenLabs processes your microphone audio and live transcript during this session. WorkforceAP may share only the saved next-step, program, and progress facts needed for Lilley through approved read-only tools. ${VOICE_TRANSCRIPT_SAVED_NOTICE}`;

const MOCK_INTERVIEW_ENDPOINT = '/api/interview/session';
const MOCK_INTERVIEW_SAVE_ENDPOINT = '/api/member/voice-interview/transcript';

/**
 * `solid` is the fill behind `--wa-on-hero` white text on the session panel's
 * Start / End buttons: a mode-constant hero hue (guide §1) so the label clears
 * 4.5:1 in both themes. White on the base `--wa-gold` measured 3.7:1 and on
 * the dark-mode `--wa-accent` / `--wa-info` 3.3:1 / 2.2:1.
 */
const AGENT_ACCENT = {
  crimson: { accent: 'var(--wa-accent)', accentDark: 'var(--wa-accent-dark)', solid: 'var(--wa-hero-crimson)' },
  gold: { accent: 'var(--wa-gold)', accentDark: 'var(--wa-gold-dark)', solid: 'var(--wa-hero-gold)' },
  blue: { accent: 'var(--wa-info)', accentDark: 'color-mix(in srgb, var(--wa-info) 75%, black)', solid: 'color-mix(in srgb, var(--wa-info) 70%, black)' },
} as const;

const SESSION_AGENTS: Record<VoiceStudioAgentKey, SessionAgentConfig> = {
  readiness: {
    label: 'Readiness Coach',
    endpoint: '/api/member/readiness/voice-session',
    saveEndpoint: '/api/counselor/feedback',
    dataUseNotice: SAVED_SESSION_NOTICE,
    ...AGENT_ACCENT.gold,
  },
  resume: {
    label: 'Resume Coach',
    endpoint: '/api/member/resume-coach/session',
    saveEndpoint: '/api/member/resume-coach/parse-suggestions',
    dataUseNotice: RESUME_COACH_DATA_USE_NOTICE,
    ...AGENT_ACCENT.crimson,
  },
  mock: {
    label: 'Mock Interview',
    endpoint: MOCK_INTERVIEW_ENDPOINT,
    saveEndpoint: MOCK_INTERVIEW_SAVE_ENDPOINT,
    dataUseNotice: SAVED_SESSION_NOTICE,
    payload: { interviewType: 'behavioral' },
    askRole: true,
    ...AGENT_ACCENT.crimson,
  },
  counselor: {
    label: 'Lilley · AI career coach',
    endpoint: '/api/counselor/session',
    saveEndpoint: '/api/counselor/feedback',
    dataUseNotice: LILLEY_DATA_USE_NOTICE,
    ...AGENT_ACCENT.blue,
  },
  business: {
    label: 'Career & Business Coach',
    endpoint: '/api/member/career-business-coach/voice-session',
    saveEndpoint: '/api/member/career-business-coach/completion',
    dataUseNotice: LILLEY_DATA_USE_NOTICE,
    ...AGENT_ACCENT.crimson,
  },
};

/**
 * Real routes each card opens. Most live under /dashboard/ai-tools/*; the
 * counselor has its own top-level route. Keyed by a stable string so card data
 * can reference a route without repeating the literal path.
 */
const TOOL_HREF = {
  'readiness-coach': '/dashboard/ai-tools/readiness-coach',
  'resume-coach': '/dashboard/resume?view=coach',
  counselor: '/dashboard/counselor',
  'career-business-coach': '/dashboard/ai-tools/career-business-coach',
  'elevator-pitch': '/dashboard/ai-tools/elevator-pitch',
  'resume-studio': '/dashboard/resume',
  'resume-rewriter': '/dashboard/resume?view=rewrite',
  'cover-letter': '/dashboard/ai-tools/cover-letter',
  'skill-checkpoints': '/dashboard/ai-tools/skill-checkpoints',
  interviews: '/dashboard/ai-tools/interviews',
  'interview-practice': '/dashboard/ai-tools/interview-practice',
  'interview-coach': '/dashboard/ai-tools/interview-coach',
  'job-match-scorer': '/dashboard/ai-tools/job-match-scorer',
  'skill-mapper': '/dashboard/ai-tools/skill-mapper',
  'training-bridge': '/dashboard/ai-tools/training-bridge',
  'linkedin-headline': '/dashboard/ai-tools/linkedin-headline',
  'linkedin-about': '/dashboard/ai-tools/linkedin-about',
  'gap-analyzer': '/dashboard/ai-tools/gap-analyzer',
  'salary-negotiation': '/dashboard/ai-tools/salary-negotiation',
  'benefits-cliff': '/dashboard/ai-tools/benefits-cliff',
  'human-messages': '/dashboard/messages',
} as const;
type ToolHrefKey = keyof typeof TOOL_HREF;
type ToolHrefMap = Record<ToolHrefKey, string>;

const TABS: Array<{ id: StudioTab; label: string }> = [
  { id: 'coaches', label: 'Coaches' },
  { id: 'session', label: 'Practice' },
  { id: 'studio', label: 'Resume' },
  { id: 'toolkit', label: 'All Tools' },
];

/** Real, instant structural-read data for the Resume Studio tab. */
export type ResumeStudioIssue = { title: string; detail: string };
export type ResumeStudioData = {
  /** Whether the member has a resume on file. */
  hasResume: boolean;
  /** Live loaders distinguish unreadable data, absence and suppressed audit reads. */
  loadStatus?: MemberResumeLoadStatus | 'not-loaded';
  /** Deterministic structural score 0–100 (instant; not the full AI composite). */
  structuralScore?: number;
  /** Real issues derived from the weakest structural dimensions. */
  issues?: ResumeStudioIssue[];
};

export interface VoiceStudioKitProps {
  /** Tab selected by the current route, including same-page navigation. */
  initialTab?: StudioTab;
  /**
   * Real resume data for the Resume Studio tab, computed server-side from the
   * member's actual resume (deterministic structural read — no fabricated data).
   */
  resumeStudio?: ResumeStudioData;
  /**
   * POST endpoint the Live Session tab calls to mint an ElevenLabs signed URL.
   * Defaults to the mock-interview agent endpoint.
   */
  sessionEndpoint?: string;
  /** JSON body posted to `sessionEndpoint` (e.g. interview role + type). */
  sessionPayload?: Record<string, unknown>;
  /** Which voice coach to retain when deep-linking to any tab. */
  initialAgent?: VoiceStudioAgentKey;
  /** Optional route overrides for credential-free fixture destinations. */
  destinationHrefs?: Partial<Record<ToolHrefKey, string>>;
  /** Count of saved AI outputs in `/dashboard/ai-tools/history`. */
  savedOutputsCount?: number;
}

export function VoiceStudioKit({
  initialTab = 'coaches',
  resumeStudio = { hasResume: false },
  sessionEndpoint = MOCK_INTERVIEW_ENDPOINT,
  sessionPayload = { role: 'a general professional role', interviewType: 'behavioral' },
  initialAgent,
  destinationHrefs,
  savedOutputsCount = 0,
}: VoiceStudioKitProps) {
  const t = useTranslations('aiToolsDiscovery');
  const ti = useTranslations('memberWorkspace.interviews');
  const toolHrefs: ToolHrefMap = { ...TOOL_HREF, ...destinationHrefs };
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const query = searchParams?.toString() ?? '';
  const [navigation, setNavigation] = useState<StudioNavigationState>(() => ({
    selection: { tab: initialTab, agentKey: initialAgent },
    received: { tab: initialTab, agentKey: initialAgent, query },
    pending: [],
  }));

  if (navigation.received.tab !== initialTab
    || navigation.received.agentKey !== initialAgent
    || navigation.received.query !== query) {
    const matchesRoute = (selection: StudioSelection) => selection.tab === initialTab && selection.agentKey === initialAgent;
    const latestPending = navigation.pending.at(-1);
    // Earlier router acknowledgements must not replace a newer local choice.
    const earlierAcknowledgement = latestPending && !matchesRoute(latestPending)
      && navigation.pending.some(matchesRoute);
    // Reconcile before rendering children, without writing back to the URL.
    setNavigation({
      selection: earlierAcknowledgement ? navigation.selection : { tab: initialTab, agentKey: initialAgent },
      received: { tab: initialTab, agentKey: initialAgent, query },
      pending: earlierAcknowledgement ? navigation.pending : [],
    });
  }

  const { tab, agentKey: selectedAgentKey } = navigation.selection;

  useEffect(() => {
    const interruptPending = (destination: URL) => {
      if (destination.origin !== window.location.origin) return;
      const isHubRoute = destination.pathname === pathname
        || (pathname === '/dashboard/ai-tools' && destination.pathname === '/dashboard/ai-tools/studio');
      if (!isHubRoute) return;
      setNavigation((current) => {
        if (!current.pending.length) return current;
        const params = destination.searchParams;
        const knownDestination = [...current.pending].reverse().find((issued) => issued.query === params.toString())
          ?? current.pending.find((issued) => issued.tab === (params.get('tab') ?? 'coaches')
            && issued.agentKey === (params.get('agent') ?? undefined));
        return {
          ...current,
          selection: knownDestination ?? current.selection,
          pending: [],
        };
      });
    };
    const onPopState = () => interruptPending(new URL(window.location.href));
    // Back/forward can cancel the latest local router request.
    // Such navigation must not be mistaken for an earlier acknowledgement.
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
    };
  }, [pathname]);

  const onResumeCoachNavigate = useCallback(() => {
    setNavigation((current) => ({
      ...current,
      selection: { tab: 'session', agentKey: 'resume' },
      pending: [],
    }));
  }, []);

  const fallbackAgent: SessionAgentConfig = {
    label: 'Mock Interview',
    endpoint: sessionEndpoint,
    payload: sessionPayload,
    askRole: true,
    ...(sessionEndpoint === MOCK_INTERVIEW_ENDPOINT
      ? { saveEndpoint: MOCK_INTERVIEW_SAVE_ENDPOINT, dataUseNotice: SAVED_SESSION_NOTICE }
      : { dataUseNotice: VOICE_PROVIDER_NOTICE }),
    ...AGENT_ACCENT.crimson,
  };
  const agent = selectedAgentKey ? SESSION_AGENTS[selectedAgentKey] : fallbackAgent;

  const selectTab = useCallback(
    (nextTab: StudioTab, nextAgent = selectedAgentKey) => {
      const selection = { tab: nextTab, agentKey: nextAgent };
      const next = new URLSearchParams(searchParams?.toString() ?? '');
      if (nextTab === 'coaches') next.delete('tab');
      else next.set('tab', nextTab);
      // Keep the selected coach on every tab so refresh can restore it.
      // Local selection also covers tab changes before search params catch up.
      if (nextAgent) next.set('agent', nextAgent);
      else next.delete('agent');
      const query = next.toString();
      setNavigation((current) => ({
        ...current,
        selection,
        // At most one entry per finite tab/coach choice, including fallback.
        pending: [
          ...(current.pending.length ? current.pending : [current.received])
            .filter((issued) => issued.tab !== nextTab || issued.agentKey !== nextAgent),
          { ...selection, query },
        ],
      }));
      router.replace(`${pathname}${query ? `?${query}` : ''}`, { scroll: false });
    },
    [pathname, router, searchParams, selectedAgentKey],
  );

  const pickAgent = (next: SessionAgentConfig) => {
    const agentKey = VOICE_STUDIO_AGENT_KEYS.find((key) => SESSION_AGENTS[key] === next);
    selectTab('session', agentKey);
  };

  return (
    <DesignSurface surface="warm">
      <style>{ORB_CSS}</style>

      <div
        style={{
          minHeight: '100%',
          display: 'flex',
          flexDirection: 'column',
          color: 'var(--wa-text)',
          maxWidth: 1280,
          margin: '0 auto',
          padding: 'var(--wa-pad-sm)',
          boxSizing: 'border-box',
        }}
        className="wa-space-y-6"
      >
        <PageOpener
          title="AI Career Tools"
          action={
            <KitLinkButton
              href="/dashboard/ai-tools/history"
              label={savedOutputsCount > 0 ? `Saved AI outputs (${savedOutputsCount})` : 'Saved AI outputs'}
              variant="secondary"
              size="sm"
              icon={<Clock size={14} aria-hidden="true" />}
            />
          }
        />
        <div className="wa-page-tabs">
          <SegmentedControl
            value={tab}
            onChange={(v) => selectTab(v as StudioTab)}
            label="Voice studio sections"
            size="sm"
            layout="hug"
          >
            {TABS.map((t) => (
              <SegmentedControlItem key={t.id} value={t.id} label={t.label} />
            ))}
          </SegmentedControl>
        </div>
        {tab === 'coaches' ? (
          <VStack as="section" gap={3} aria-labelledby="ai-tools-start-heading">
            <h2 id="ai-tools-start-heading" className="wa-text-lg wa-font-bold">{t('startTitle')}</h2>
            <HStack gap={3} wrap="wrap">
              <KitLinkButton href={toolHrefs['resume-studio']} label={t('resume')} size="md" className="wa-min-h-11 wa-max-w-full wa-whitespace-normal wa-h-auto" />
              <KitLinkButton href={toolHrefs.interviews} label={ti('title')} size="md" className="wa-min-h-11 wa-max-w-full wa-whitespace-normal wa-h-auto" />
              <KitLinkButton href={toolHrefs['cover-letter']} label={t('coverLetter')} size="md" className="wa-min-h-11 wa-max-w-full wa-whitespace-normal wa-h-auto" />
            </HStack>
            <details className={styles.preparation}>
              <summary className="wa-kit-focus">{t('preparationTitle')}</summary>
              <p>{t('startIntro')}</p>
              <p>{t('preparation')}</p>
            </details>
          </VStack>
        ) : null}
        <div
          role="region"
          id={`vs-panel-${tab}`}
          aria-label={TABS.find((section) => section.id === tab)?.label}
          style={{ flex: 1, display: 'flex', flexDirection: 'column' }}
        >
          {tab === 'coaches' && <CoachesPanel onPick={pickAgent} toolHrefs={toolHrefs} />}
          {tab === 'session' && <SessionPanel key={selectedAgentKey ?? `fallback:${sessionEndpoint}`} agent={agent} />}
          {tab === 'studio' && <StudioPanel data={resumeStudio} onResumeCoachNavigate={onResumeCoachNavigate} toolHrefs={toolHrefs} />}
          {tab === 'toolkit' && <ToolkitPanel toolHrefs={toolHrefs} />}
        </div>
      </div>
    </DesignSurface>
  );
}

/* ============================================================ */
/* VIEW: VOICE COACHES HUB                                       */
/* ============================================================ */

interface CoachCard {
  key: string;
  variant: 'gold' | 'crimson' | 'crimson-deep' | 'counselor' | 'dark' | 'gold-light';
  Icon: LucideIcon;
  badge: string;
  title: string;
  body: string;
  ctaIcon: LucideIcon;
  cta: string;
  /** Real route this card opens (non-voice cards, e.g. the elevator builder). */
  href?: string;
  /** Voice agent this card runs — clicking opens the in-page Live Session tab. */
  agent?: SessionAgentConfig;
}

const COACH_CARDS: CoachCard[] = [
  {
    key: 'readiness',
    variant: 'gold',
    Icon: Target,
    badge: 'READINESS',
    title: 'Readiness Coach',
    body: 'Stuck on what to do next? Talk through resume, training, applications, or interviews and leave with one clear next step.',
    ctaIcon: Mic,
    cta: 'Start session',
    agent: SESSION_AGENTS.readiness,
  },
  {
    key: 'resume',
    variant: 'crimson',
    Icon: Sparkles,
    badge: 'RESUME',
    title: 'Resume Coach',
    body: 'Reads your uploaded resume or the draft you are editing, then coaches you line by line on bullets, framing, and gaps.',
    ctaIcon: Mic,
    cta: 'Start session',
    agent: SESSION_AGENTS.resume,
  },
  {
    key: 'mock',
    variant: 'crimson-deep',
    Icon: AudioLines,
    badge: 'PRACTICE',
    title: 'Mock Interview',
    body: 'A realistic interviewer for the role you name: answer out loud, then review your transcript and feedback.',
    ctaIcon: Play,
    cta: 'Start practice',
    agent: SESSION_AGENTS.mock,
  },
  {
    key: 'counselor',
    variant: 'counselor',
    Icon: Headphones,
    badge: 'LILLEY',
    title: 'Lilley · AI career coach',
    body: 'Talk with an AI coach about your WorkforceAP plan, training, and next step. Use the full Lilley workspace for saved sessions and action plans.',
    ctaIcon: Mic,
    cta: 'Start session',
    agent: SESSION_AGENTS.counselor,
  },
  {
    key: 'business',
    variant: 'crimson',
    Icon: Briefcase,
    badge: 'ADVANCED',
    title: 'Career & Business Coach',
    body: 'Lilley in a wider lane: project management, sales, marketing, communication, and business questions beyond your program.',
    ctaIcon: Mic,
    cta: 'Start session',
    agent: SESSION_AGENTS.business,
  },
  {
    key: 'elevator',
    variant: 'gold-light',
    Icon: Zap,
    badge: '10–20 SEC',
    title: 'Elevator Introduction',
    body: 'Not a voice coach: writes a 10–20 second intro from your profile, saves it, then lets you rehearse it on camera.',
    ctaIcon: ArrowRight,
    cta: 'Build intro',
    href: TOOL_HREF['elevator-pitch'],
  },
];

function CoachesPanel({ onPick, toolHrefs }: { onPick: (agent: SessionAgentConfig) => void; toolHrefs: ToolHrefMap }) {
  const t = useTranslations('memberWorkspace.ai');
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
      <div className="wa-flex wa-items-center wa-justify-between wa-flex-wrap" style={{ gap: 12 }}>
        <p style={{ fontSize: 'var(--wa-type-body)', color: 'var(--wa-muted)', margin: 0, maxWidth: '42rem' }}>
          Real-time spoken coaching. Your program context is included automatically.
        </p>
        <HStack gap={2} align="center" data-testid="live-voice-caption">
          <StatusDot variant="success" label="Live voice session available" isPulsing />
          <p
            style={{
              margin: 0,
              fontSize: 'var(--wa-type-meta)',
              color: 'var(--wa-muted)',
              fontWeight: 500,
            }}
          >
            Live voice · ~5 min
          </p>
        </HStack>
      </div>

      <div className="wa-grid wa-grid-cols-1 md:wa-grid-cols-2 lg:wa-grid-cols-3 wa-gap-5">
        {COACH_CARDS.map((c) => (
          <CoachCardView key={c.key} card={c.href ? { ...c, href: resolveToolHref(c.href, toolHrefs) } : c} onPick={onPick} />
        ))}
      </div>
      <div className={workspaceStyles.navigation}>
        <Link href={toolHrefs['resume-coach']} className="wa-kit-focus">{t('openResumeCoach')}</Link>
        <Link href={toolHrefs.counselor} className="wa-kit-focus">{t('lilley')}</Link>
        <Link href={toolHrefs['human-messages']} className="wa-kit-focus">{t('humanLink')}</Link>
      </div>
    </section>
  );
}

/**
 * Card shadows tint the card's own hue, never an rgba() literal, so they
 * follow light-dark() (and the org accent where the fill is the accent):
 * `--wa-accent` under the crimson / accent gradients, `--wa-gold` under the
 * gold gradient, the panel chrome under the dark card and the kit's surface
 * shadow token under the light-body cards (#2491 follow-up).
 */
const ACCENT_CARD_SHADOW = '0 10px 15px -3px color-mix(in srgb, var(--wa-accent) 15%, transparent)';
const GOLD_CARD_SHADOW = '0 10px 15px -3px color-mix(in srgb, var(--wa-gold) 15%, transparent)';
const DARK_CARD_SHADOW = '0 10px 15px -3px color-mix(in srgb, var(--wa-sidebar-bg) 20%, transparent)';

function CoachCardView({ card, onPick }: { card: CoachCard; onPick: (agent: SessionAgentConfig) => void }) {
  const t = useTranslations('memberWorkspace.ai');
  const { variant, Icon, badge, title: originalTitle, body: originalBody, ctaIcon: Cta, cta } = card;
  const title = card.key === 'counselor' ? t('lilley') : originalTitle;
  const body = card.key === 'counselor' ? t('lilleyDescription') : originalBody;

  // Per-variant styling roles, pulled from the mockup.
  const isLightBody = variant === 'counselor' || variant === 'gold-light';
  let cardStyle: React.CSSProperties;
  let iconChip: React.CSSProperties;
  let bodyColor: string;
  let ctaColor: string | undefined;

  switch (variant) {
    case 'gold':
      cardStyle = { background: 'linear-gradient(to bottom right, var(--wa-hero-gold), var(--wa-hero-gold-dark))', color: 'var(--wa-on-hero)', border: '1px solid rgba(255,255,255,0.14)', boxShadow: GOLD_CARD_SHADOW };
      iconChip = { background: 'rgba(255,255,255,0.22)' };
      bodyColor = 'rgba(255,255,255,0.92)';
      ctaColor = undefined;
      break;
    case 'crimson':
      cardStyle = { background: 'linear-gradient(to bottom right, var(--wa-hero-crimson), var(--wa-hero-crimson-dark))', color: 'var(--wa-on-hero)', border: '1px solid rgba(255,255,255,0.14)', boxShadow: ACCENT_CARD_SHADOW };
      iconChip = { background: 'rgba(255,255,255,0.22)' };
      bodyColor = 'rgba(255,255,255,0.92)';
      break;
    case 'crimson-deep':
      cardStyle = { background: 'linear-gradient(to bottom right, var(--wa-hero-crimson-dark), color-mix(in srgb, var(--wa-hero-crimson-dark) 70%, black))', color: 'var(--wa-on-hero)', border: '1px solid rgba(255,255,255,0.14)', boxShadow: ACCENT_CARD_SHADOW };
      iconChip = { background: 'rgba(255,255,255,0.22)' };
      bodyColor = 'rgba(255,255,255,0.92)';
      break;
    case 'counselor':
      cardStyle = { background: 'var(--wa-surface)', border: '1px solid var(--wa-border)', color: 'var(--wa-text)', boxShadow: 'var(--wa-shadow)' };
      iconChip = { background: 'var(--wa-info-soft)', color: 'var(--wa-info)', border: '1px solid var(--wa-border)' };
      bodyColor = 'var(--wa-muted)';
      ctaColor = 'var(--wa-info)';
      break;
    case 'dark':
      cardStyle = { background: 'var(--wa-sidebar-bg)', color: 'var(--wa-sidebar-text)', border: '1px solid var(--wa-sidebar-border)', boxShadow: DARK_CARD_SHADOW };
      iconChip = { background: 'var(--wa-accent-fill)' };
      bodyColor = 'rgba(255,255,255,0.9)';
      break;
    case 'gold-light':
    default:
      // Use theme tokens only (no hardcoded cream) so the card flips in dark
      // mode — the previous hardcoded cream + flipping text tokens made
      // this card unreadable in dark. CTA uses --wa-text for guaranteed AA;
      // the gold identity carries through the icon chip + badge.
      cardStyle = { background: 'var(--wa-gold-soft)', border: '1px solid var(--wa-border)', color: 'var(--wa-text)', boxShadow: 'var(--wa-shadow)' };
      iconChip = { background: 'var(--wa-gold-soft)', color: 'var(--wa-gold-dark)', border: '1px solid var(--wa-border)' };
      bodyColor = 'var(--wa-text)';
      ctaColor = 'var(--wa-text)';
      break;
  }

  const sharedStyle: React.CSSProperties = {
    textAlign: 'left',
    borderRadius: 24,
    padding: 'clamp(20px, 5vw, 28px)',
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'space-between',
    cursor: 'pointer',
    minHeight: 210,
    border: 'none',
    ...cardStyle,
  };

  const inner = (
    <>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div style={{ padding: 12, borderRadius: 16, display: 'inline-flex', ...iconChip }}>
          <Icon size={20} aria-hidden="true" />
        </div>
        {isLightBody ? (
          <Token label={badge} size="sm" color="gray" />
        ) : (
          <span className="wa-voice-coach-badge--on-color">{badge}</span>
        )}
      </div>
      <div>
        <h2 style={{ fontWeight: 800, fontSize: 20, letterSpacing: '-0.02em' }}>{title}</h2>
        <p style={{ fontSize: 'var(--wa-type-body)', color: bodyColor, marginTop: 6, lineHeight: 1.5 }}>{body}</p>
        <div
          style={{
            marginTop: 14,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 'var(--wa-type-meta)',
            fontWeight: 700,
            color: ctaColor ?? (isLightBody ? 'var(--wa-text)' : 'var(--wa-on-accent)'),
          }}
        >
          <Cta size={13} aria-hidden="true" />
          {cta}
        </div>
      </div>
    </>
  );

  // Voice coaches open the in-page Live Session tab with their own agent;
  // non-voice cards (the elevator builder) still navigate via a real route.
  if (card.agent) {
    const agent = card.agent;
    return (
      <button type="button" onClick={() => onPick(agent)} className="wa-kit-focus vs-hero-card" style={sharedStyle}>
        {inner}
      </button>
    );
  }
  if (card.href) {
    return (
      <Link href={card.href} className="wa-kit-focus vs-hero-card" style={{ ...sharedStyle, textDecoration: 'none' }}>
        {inner}
      </Link>
    );
  }
  return (
    <div className="wa-kit-focus vs-hero-card" style={sharedStyle}>
      {inner}
    </div>
  );
}

/* ============================================================ */
/* VIEW: LIVE VOICE SESSION                                      */
/* ============================================================ */

type SessionPhase = 'idle' | 'connecting' | 'active' | 'ended';
type TranscriptLine = { speaker: 'agent' | 'user'; text: string };

type SaveState = 'none' | 'saving' | 'saved' | 'short' | 'failed';
const SAVE_LABEL: Record<SaveState, string> = {
  none: 'ENDED',
  saving: 'SAVING…',
  saved: 'SAVED',
  short: 'TOO SHORT FOR HISTORY',
  failed: 'NOT SAVED',
};
/** Browsers reject larger keepalive requests. */
const KEEPALIVE_MAX_BYTES = 60_000;

/** Always-dark session stage — tint from `--wa-sidebar-*`, never raw white. */
/* Live-session chrome is --wa-sidebar-bg (dark in both themes). White at 40%
   over it measures ~3.8:1, so SESSION_FAINT is reserved for non-text (the idle
   status dot, dividers). Text on the chrome uses SESSION_MUTED or stronger:
   60% white over #161616 is ~7:1 (WAP-100). */
const SESSION_FAINT = 'color-mix(in srgb, var(--wa-sidebar-text) 40%, transparent)';
const SESSION_SOFT = 'color-mix(in srgb, var(--wa-sidebar-text) 50%, transparent)';
const SESSION_MUTED = 'color-mix(in srgb, var(--wa-sidebar-text) 60%, transparent)';
const SESSION_INK = 'color-mix(in srgb, var(--wa-sidebar-text) 90%, transparent)';
const SESSION_CHIP = 'color-mix(in srgb, var(--wa-sidebar-text) 10%, transparent)';
const SESSION_CHIP_STRONG = 'color-mix(in srgb, var(--wa-sidebar-text) 12%, transparent)';
/** Agent accent as a text/icon foreground on the dark session chrome. The
 *  light-mode accents (#ad2c4d crimson 2.8:1, #a47f38 gold 4.9:1 on #161616)
 *  are fills, not foregrounds, there; lifting them 40% toward the chrome text
 *  colour keeps the agent identity and clears 4.5:1 in both themes (WAP-100). */
const sessionAccentText = (accent: string) => `color-mix(in srgb, ${accent} 60%, var(--wa-sidebar-text))`;

function formatClock(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * Live Voice Session — a REAL ElevenLabs conversation (mints a signed URL from
 * `agent.endpoint`, then runs `Conversation.startSession`). Every voice coach
 * routes through this one panel, so the experience is identical across agents;
 * the audio-reactive orb, timer, transcript, mute and end are all driven by the
 * live session, not canned content.
 */
function SessionPanel({ agent }: { agent: SessionAgentConfig }) {
  const t = useTranslations('memberWorkspace.ai');
  const { label: originalLabel, endpoint, payload, accent, accentDark, solid, askRole, dataUseNotice, saveEndpoint } = agent;
  const label = agent === SESSION_AGENTS.counselor ? t('lilley') : originalLabel;
  const [phase, setPhase] = useState<SessionPhase>('idle');
  const [error, setError] = useState('');
  const [agentSpeaking, setAgentSpeaking] = useState(false);
  const [muted, setMuted] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [lines, setLines] = useState<TranscriptLine[]>([]);
  const [role, setRole] = useState('');
  const [interviewType, setInterviewType] = useState('behavioral');
  const [saveState, setSaveState] = useState<SaveState>('none');

  const linesRef = useRef<TranscriptLine[]>([]);
  const saveClaimedRef = useRef(false);
  const sessionInfoRef = useRef<Record<string, string>>({});
  const convRef = useRef<Conversation | null>(null);
  const startupRef = useRef<AbortController | null>(null);
  const intentionalRef = useRef(false);
  const phaseRef = useRef<SessionPhase>('idle');
  const startedAtRef = useRef<number | null>(null);
  const transcriptScrollRef = useRef<HTMLDivElement | null>(null);

  const userTurns = lines.filter((l) => l.speaker === 'user').length;
  const isLive = phase === 'active';

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  // Running clock — real elapsed time, only while the session is active.
  useEffect(() => {
    if (phase !== 'active') {
      if (phase === 'idle') setElapsed(0);
      return;
    }
    startedAtRef.current = Date.now();
    setElapsed(0);
    const id = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - (startedAtRef.current ?? Date.now())) / 1000));
    }, 1000);
    return () => window.clearInterval(id);
  }, [phase]);

  // Auto-follow the transcript as new lines arrive.
  useEffect(() => {
    const el = transcriptScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  /** Saves this session's transcript once. A failed save can be tried again. */
  const saveTranscript = useCallback(async (leaving = false) => {
    if (!saveEndpoint || saveClaimedRef.current) return;
    if (!linesRef.current.some((line) => line.speaker === 'user')) return;
    saveClaimedRef.current = true;
    const session = startupRef.current;
    const isCurrent = () => startupRef.current === session;
    const body = JSON.stringify({
      ...sessionInfoRef.current,
      transcript: linesRef.current.map(({ speaker, text }) => ({ speaker, role: speaker, text })),
    });
    setSaveState('saving');
    let result: SaveState = 'failed';
    try {
      const response = await fetch(saveEndpoint, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: leaving && new Blob([body]).size < KEEPALIVE_MAX_BYTES,
      });
      const data = await response.json().catch(() => null) as { saved?: boolean; reason?: string } | null;
      if (response.ok && data?.saved === true) result = 'saved';
      else if (response.ok && data?.reason === 'too_short') result = 'short';
    } catch {
      // Reported below as not saved.
    }
    if (!isCurrent()) return;
    if (result === 'failed') saveClaimedRef.current = false;
    setSaveState(result);
  }, [saveEndpoint]);

  useEffect(() => {
    if (phase === 'ended') void saveTranscript();
  }, [phase, saveTranscript]);

  // Leaving, or closing the page, must not lose a live conversation or one whose
  // save failed. A transcript already saved or being saved is not sent again.
  useEffect(() => {
    const saveBeforeLeaving = () => void saveTranscript(true);
    window.addEventListener('pagehide', saveBeforeLeaving);
    return () => {
      window.removeEventListener('pagehide', saveBeforeLeaving);
      saveBeforeLeaving();
    };
  }, [saveTranscript]);

  // End any live session if the user leaves the tab/page.
  useEffect(() => {
    return () => {
      startupRef.current?.abort();
      intentionalRef.current = true;
      convRef.current?.endSession();
    };
  }, []);

  const start = useCallback(async () => {
    // Last chance for the previous conversation if its save failed.
    void saveTranscript(true);
    const startup = new AbortController();
    startupRef.current?.abort();
    startupRef.current = startup;
    setError('');
    setLines([]);
    linesRef.current = [];
    saveClaimedRef.current = false;
    setSaveState('none');
    sessionInfoRef.current = {
      sessionId: crypto.randomUUID(),
      ...(askRole ? { role: role.trim(), interviewType } : {}),
    };
    intentionalRef.current = false;
    setPhase('connecting');

    // Mic probe first — keeps the permission prompt tied to the click.
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
    } catch {
      if (startup.signal.aborted) return;
      setError('Microphone access is required. Allow it in your browser and try again.');
      setPhase('idle');
      return;
    }
    if (startup.signal.aborted) return;

    let signedUrl: string;
    let dynamicVariables: Record<string, string | number | boolean> | undefined;
    try {
      const effectivePayload = askRole
        ? { ...(payload ?? {}), role: role.trim() || 'a general professional role', interviewType }
        : payload ?? {};
      const data = await requestVoiceSession(endpoint, effectivePayload, startup.signal);
      signedUrl = data.signedUrl;
      dynamicVariables = data.dynamicVariables;
    } catch (err) {
      if (startup.signal.aborted) return;
      setError(err instanceof Error ? err.message : 'Could not start the session.');
      setPhase('idle');
      return;
    }
    if (startup.signal.aborted) return;

    const callbacks = {
      onConnect: () => { if (!startup.signal.aborted) setPhase('active'); },
      onDisconnect: (details: unknown) => {
        if (startup.signal.aborted) return;
        const intentional = intentionalRef.current;
        intentionalRef.current = false;
        setAgentSpeaking(false);
        if (!intentional && phaseRef.current === 'connecting') {
          const reason = (details as { message?: string } | undefined)?.message;
          setError(reason || 'Connection lost before the session started. Please try again.');
          setPhase('idle');
        } else {
          setPhase('ended');
        }
      },
      onMessage: (event: unknown) => {
        if (startup.signal.aborted) return;
        const ev = event as Record<string, unknown>;
        const rawText =
          typeof ev.message === 'string'
            ? ev.message
            : typeof ev.text === 'string'
              ? ev.text
              : '';
        const text = rawText.trim();
        if (!text) return;
        const isAgent = ev.role === 'agent' || ev.source === 'ai' || ev.type === 'agent_response';
        const isUser = ev.role === 'user' || ev.source === 'user' || ev.type === 'user_transcript';
        if (!isAgent && !isUser) return;
        setAgentSpeaking(isAgent);
        linesRef.current = [...linesRef.current, { speaker: isAgent ? 'agent' : 'user', text }];
        setLines(linesRef.current);
      },
      onError: (msg: unknown) => {
        if (startup.signal.aborted) return;
        setError(typeof msg === 'string' && msg ? msg : 'Connection error. Please try again.');
        // A dropped conversation has ended: keep what was said.
        setPhase(phaseRef.current === 'active' ? 'ended' : 'idle');
      },
    };

    try {
      const { Conversation: ConversationClient } = await import('@elevenlabs/client');
      if (startup.signal.aborted) return;
      const hasVars = Boolean(dynamicVariables && Object.keys(dynamicVariables).length > 0);
      let conversation: Conversation;
      if (hasVars) {
        try {
          conversation = await ConversationClient.startSession({ signedUrl, dynamicVariables, ...callbacks });
        } catch {
          throw new Error('Your personalized coach context could not be attached. Please try again.');
        }
      } else {
        conversation = await ConversationClient.startSession({ signedUrl, ...callbacks });
      }
      if (startup.signal.aborted) {
        await conversation.endSession();
        return;
      }
      convRef.current = conversation;
    } catch (err) {
      if (startup.signal.aborted) return;
      setError(err instanceof Error ? err.message : 'Voice session failed to start.');
      setPhase('idle');
    }
  }, [endpoint, payload, askRole, role, interviewType, saveTranscript]);

  // Live audio level (0..1) for the reactive orb — max of mic + agent volume.
  const getLevel = useCallback(() => {
    const c = convRef.current;
    if (!c) return 0;
    try {
      const input = typeof c.getInputVolume === 'function' ? c.getInputVolume() : 0;
      const output = typeof c.getOutputVolume === 'function' ? c.getOutputVolume() : 0;
      return Math.max(input || 0, output || 0);
    } catch {
      return 0;
    }
  }, []);

  const end = useCallback(() => {
    intentionalRef.current = true;
    convRef.current?.endSession();
    setAgentSpeaking(false);
    setPhase('ended');
  }, []);

  const reset = useCallback(() => {
    intentionalRef.current = true;
    convRef.current?.endSession();
    convRef.current = null;
    setPhase('idle');
    setError('');
    setLines([]);
    setMuted(false);
    setAgentSpeaking(false);
  }, []);

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      try {
        convRef.current?.setMicMuted(next);
      } catch {
        /* ignore — mute is best-effort */
      }
      return next;
    });
  }, []);

  // Status line (top-left of the orb panel).
  const status =
    phase === 'active'
      ? `Connected · ${label}`
      : phase === 'connecting'
        ? 'Connecting…'
        : phase === 'ended'
          ? 'Session ended'
          : `Ready · ${label}`;
  const dotColor = phase === 'active' ? 'var(--wa-success)' : phase === 'connecting' ? 'var(--wa-gold)' : SESSION_FAINT;

  // Big status caption under the orb.
  const caption =
    phase === 'active'
      ? agentSpeaking
        ? `${label} is speaking…`
        : 'Listening — speak when ready'
      : phase === 'connecting'
        ? 'Connecting to your coach…'
        : phase === 'ended'
          ? 'Session ended'
          : `Start a live session with the ${label}`;
  const subCaption =
    phase === 'active'
      ? muted
        ? 'Microphone muted — tap the mic to unmute'
        : 'Answer out loud — the live transcript appears on this page'
      : phase === 'ended'
        ? 'Review the transcript below, then run another round when you are ready.'
        : phase === 'idle'
          ? 'Real-time voice coaching. Microphone required.'
          : 'Checking your microphone and connecting to your coach…';

  return (
    // flex-start (not center): centering split the leftover height into a
    // large dead band ABOVE the section title; anchoring to the top with the
    // tall clamped stage reads intentional and keeps the heading scannable.
    <section style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'flex-start', gap: 16 }}>
      <div className="wa-flex wa-items-baseline wa-justify-between wa-flex-wrap" style={{ gap: 8 }}>
        <h2 style={{ fontWeight: 800, fontSize: 17, letterSpacing: '-0.02em', margin: 0 }}>{label}</h2>
        <p style={{ fontSize: 'var(--wa-type-meta)', color: 'var(--wa-muted)', margin: 0 }}>Live voice · program context included</p>
      </div>

      {/* Dark "stage" — an intentional, always-dark media surface (like a call/theater
          screen) rather than a page-theme surface, framed in a themed bezel so it
          reads as deliberate in both light and dark mode instead of a stray black box. */}
      <div
        style={{
          background: 'var(--wa-surface)',
          border: '1px solid var(--wa-border)',
          borderRadius: 28,
          padding: 6,
          boxShadow: 'var(--wa-shadow-lg)',
        }}
      >
        <div style={{ background: 'var(--wa-sidebar-bg)', borderRadius: 22, overflow: 'hidden' }}>
          <div className="wa-grid wa-grid-cols-1 lg:wa-grid-cols-5" style={{ minHeight: 'clamp(560px, 60vh, 720px)' }}>
          {/* Orb / status — spans 3 of 5 on lg */}
          <div
            className="lg:wa-col-span-3"
            style={{
              padding: 'clamp(20px, 5vw, 32px)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--wa-sidebar-text)',
              position: 'relative',
            }}
          >
            <div style={{ alignSelf: 'stretch', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ minWidth: 0, display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--wa-type-meta)', fontWeight: 700 }}>
                <span aria-hidden="true" className={isLive ? 'vs-dot' : undefined} style={{ width: 8, height: 8, flexShrink: 0, borderRadius: 999, background: dotColor }} />
                {status}
              </div>
              <div style={{ flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--wa-type-meta)', color: SESSION_MUTED }}>
                <Clock size={13} aria-hidden="true" />
                {formatClock(elapsed)}
              </div>
            </div>

            {/* audio-reactive orb — core scale + rings track live mic/agent volume */}
            <div style={{ margin: '20px 0' }}>
              <VoiceOrb
                getLevel={getLevel}
                active={isLive}
                muted={muted}
                connecting={phase === 'connecting'}
                accent={accent}
                accentDark={accentDark}
                size={168}
              />
            </div>

            {/* equalizer — only while the coach is actively speaking */}
            {isLive && agentSpeaking ? (
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 4, height: 32, marginBottom: 12 }}>
                {[0, 0.15, 0.3, 0.1, 0.25].map((delay, i) => (
                  <span
                    key={i}
                    className="vs-eqbar"
                    style={{ width: 4, background: accent, borderRadius: 999, animationDelay: `${delay}s` }}
                  />
                ))}
              </div>
            ) : (
              <div style={{ height: 32, marginBottom: 12 }} aria-hidden />
            )}

            <p style={{ fontSize: 'var(--wa-type-body)', fontWeight: 600 }}>{caption}</p>
            <p style={{ fontSize: 'var(--wa-type-meta)', color: SESSION_SOFT, marginTop: 4, textAlign: 'center', maxWidth: 320 }}>{subCaption}</p>

            {error ? (
              <div
                role="alert"
                style={{
                  marginTop: 16,
                  maxWidth: 360,
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  background: 'color-mix(in srgb, var(--wa-danger) 18%, transparent)',
                  border: '1px solid color-mix(in srgb, var(--wa-danger) 45%, transparent)',
                  borderRadius: 12,
                  padding: '10px 14px',
                  fontSize: 'var(--wa-type-meta)',
                  color: 'color-mix(in srgb, var(--wa-danger) 55%, var(--wa-sidebar-text))',
                  textAlign: 'left',
                }}
              >
                <AlertTriangle size={14} aria-hidden style={{ flexShrink: 0, marginTop: 1 }} />
                <span>{error}</span>
              </div>
            ) : null}

            {/* role picker — only for agents that ask (Mock Interview), before start */}
            {phase === 'idle' && askRole ? (
              <div style={{ width: '100%', maxWidth: 360, marginTop: 20, display: 'flex', flexDirection: 'column', gap: 12, textAlign: 'left' }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 'var(--wa-type-meta)', fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase', color: SESSION_MUTED }}>
                    Target role
                  </span>
                  <input
                    type="text"
                    value={role}
                    onChange={(e) => setRole(e.target.value)}
                    placeholder="e.g. Cloud Support Associate"
                    className="vs-focus-dark"
                    style={{
                      background: 'color-mix(in srgb, var(--wa-sidebar-bg) 82%, black)',
                      border: '1px solid var(--wa-sidebar-border)',
                      borderRadius: 10,
                      padding: '10px 12px',
                      color: 'var(--wa-sidebar-text)',
                      fontSize: 'var(--wa-type-body)',
                    }}
                  />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 'var(--wa-type-meta)', fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase', color: SESSION_MUTED }}>
                    Interview type
                  </span>
                  <select
                    value={interviewType}
                    onChange={(e) => setInterviewType(e.target.value)}
                    className="vs-focus-dark"
                    style={{
                      background: 'color-mix(in srgb, var(--wa-sidebar-bg) 82%, black)',
                      border: '1px solid var(--wa-sidebar-border)',
                      borderRadius: 10,
                      padding: '10px 12px',
                      color: 'var(--wa-sidebar-text)',
                      fontSize: 'var(--wa-type-body)',
                      cursor: 'pointer',
                    }}
                  >
                    <option value="behavioral">Behavioral</option>
                    <option value="technical">Technical</option>
                    <option value="general">General / screening</option>
                  </select>
                </label>
                <p style={{ fontSize: 'var(--wa-type-meta)', color: SESSION_MUTED, margin: 0 }}>
                  Leave the role blank for a general practice interview.
                </p>
              </div>
            ) : null}

            {phase === 'idle' || phase === 'ended' ? (
              <p
                role="note"
                aria-label="Voice session data use"
                style={{
                  maxWidth: 440,
                  margin: '20px 0 0',
                  color: SESSION_MUTED,
                  fontSize: 'var(--wa-type-meta)',
                  lineHeight: 1.55,
                  textAlign: 'center',
                }}
              >
                {dataUseNotice}{' '}
                <Link href="/privacy" style={{ color: 'var(--wa-sidebar-text)', textDecoration: 'underline' }}>
                  Privacy details
                </Link>
              </p>
            ) : null}

            {/* controls — real start / mute / end depending on phase */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap', gap: 12, marginTop: 28 }}>
              {phase === 'active' ? (
                <>
                  <button
                    type="button"
                    className="vs-focus-dark vs-btn-solid"
                    aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
                    aria-pressed={muted}
                    title={muted ? 'Unmute microphone' : 'Mute microphone'}
                    onClick={toggleMute}
                    style={{ ...circleBtn, background: muted ? accent : SESSION_CHIP }}
                  >
                    {muted ? <MicOff size={16} aria-hidden="true" /> : <Mic size={16} aria-hidden="true" />}
                  </button>
                  <button
                    type="button"
                    className="vs-focus-dark vs-btn-solid"
                    onClick={end}
                    style={{
                      padding: '12px 24px',
                      borderRadius: 999,
                      background: solid,
                      color: 'var(--wa-on-hero)',
                      fontWeight: 700,
                      fontSize: 'var(--wa-type-body)',
                      border: 'none',
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <PhoneOff size={15} aria-hidden="true" />
                    End Session
                  </button>
                </>
              ) : phase === 'connecting' ? (
                <button
                  type="button"
                  className="vs-focus-dark"
                  disabled
                  style={{
                    padding: '12px 28px',
                    borderRadius: 999,
                    background: SESSION_CHIP_STRONG,
                    color: 'var(--wa-sidebar-text)',
                    fontWeight: 700,
                    fontSize: 'var(--wa-type-body)',
                    border: 'none',
                    cursor: 'wait',
                    opacity: 0.7,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <span className="vs-dot" style={{ width: 8, height: 8, borderRadius: 999, background: 'var(--wa-sidebar-text)' }} />
                  Connecting…
                </button>
              ) : (
                <button
                  type="button"
                  className="vs-focus-dark vs-btn-solid"
                  onClick={() => void start()}
                  style={{
                    padding: '12px 28px',
                    borderRadius: 999,
                    background: solid,
                    color: 'var(--wa-on-hero)',
                    fontWeight: 700,
                    fontSize: 'var(--wa-type-body)',
                    border: 'none',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  {phase === 'ended' ? <Play size={15} aria-hidden="true" /> : <Mic size={15} aria-hidden="true" />}
                  {phase === 'ended' ? 'Start again' : 'Start session'}
                </button>
              )}
            </div>
          </div>

          {/* live transcript — spans 2 of 5 on lg */}
          <div
            className="lg:wa-col-span-2"
            style={{
              background: 'color-mix(in srgb, var(--wa-sidebar-bg) 82%, black)',
              borderTop: '1px solid var(--wa-sidebar-border)',
              padding: 24,
              display: 'flex',
              flexDirection: 'column',
            }}
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', columnGap: 8, marginBottom: 16 }}>
              <h3 style={{ fontWeight: 700, color: 'var(--wa-sidebar-text)', fontSize: 'var(--wa-type-body)', display: 'flex', alignItems: 'center', gap: 8 }}>
                <Captions size={15} color={sessionAccentText(accent)} aria-hidden="true" />
                Live Transcript
              </h3>
              <span role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--wa-type-meta)', color: SESSION_MUTED, fontWeight: 700 }}>
                {isLive ? 'LIVE' : phase === 'ended' ? SAVE_LABEL[saveState] : 'IDLE'}
                {phase === 'ended' && saveState === 'failed' ? (
                  <button
                    type="button"
                    className="vs-focus-dark"
                    onClick={() => void saveTranscript()}
                    style={{ background: 'none', border: 'none', minHeight: 44, padding: '0 4px', color: 'var(--wa-sidebar-text)', font: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}
                  >
                    Save again
                  </button>
                ) : null}
              </span>
            </div>

            <div
              ref={transcriptScrollRef}
              role="log"
              aria-live="polite"
              style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 12, overflowY: 'auto', fontSize: 'var(--wa-type-meta)', minHeight: 0 }}
            >
              {lines.length === 0 ? (
                <p style={{ color: SESSION_MUTED, fontStyle: 'italic', margin: 0 }}>
                  {phase === 'active'
                    ? 'Waiting for speech — your conversation will appear here.'
                    : phase === 'connecting'
                      ? 'Connecting…'
                      : 'Start the session to begin a live transcript.'}
                </p>
              ) : (
                lines.map((line, i) =>
                  line.speaker === 'agent' ? (
                    <div key={`${i}-${line.text.slice(0, 16)}`}>
                      <div style={{ ...transcriptLabelCoach, color: sessionAccentText(accent) }}>Coach</div>
                      <div style={{ ...bubble, background: 'var(--wa-sidebar-bg)', color: SESSION_INK, borderTopLeftRadius: 4 }}>
                        {line.text}
                      </div>
                    </div>
                  ) : (
                    <div key={`${i}-${line.text.slice(0, 16)}`} style={{ textAlign: 'right' }}>
                      <div style={transcriptLabelYou}>You</div>
                      <div
                        style={{
                          ...bubble,
                          background: solid,
                          color: 'var(--wa-on-hero)',
                          borderTopRightRadius: 4,
                          display: 'inline-block',
                          textAlign: 'left',
                        }}
                      >
                        {line.text}
                      </div>
                    </div>
                  )
                )
              )}
            </div>

            <div
              style={{
                marginTop: 16,
                paddingTop: 16,
                borderTop: '1px solid var(--wa-sidebar-border)',
                display: 'grid',
                gridTemplateColumns: 'repeat(3, 1fr)',
                gap: 8,
                textAlign: 'center',
              }}
            >
              <SessionStat value={String(lines.length)} label="Exchanges" color="var(--wa-sidebar-text)" />
              <SessionStat value={String(userTurns)} label="Your turns" color={sessionAccentText('var(--wa-success)')} />
              <SessionStat value={formatClock(elapsed)} label="Duration" color={sessionAccentText('var(--wa-gold)')} />
            </div>
          </div>
        </div>
        </div>
      </div>
      <p style={{ textAlign: 'center', fontSize: 'var(--wa-type-meta)', color: 'var(--wa-muted)', marginTop: 0 }}>
        Speak naturally with the AI coach. Your live transcript appears here while you practice.
      </p>
    </section>
  );
}

function SessionStat({ value, label, color }: { value: string; label: string; color: string }) {
  return (
    <div>
      <div style={{ fontSize: 18, fontWeight: 800, color, fontVariantNumeric: 'tabular-nums' }}>{value}</div>
      <div style={{ fontSize: 'var(--wa-type-meta)', color: SESSION_MUTED, fontWeight: 700, textTransform: 'uppercase' }}>{label}</div>
    </div>
  );
}

const circleBtn: React.CSSProperties = {
  width: 48,
  height: 48,
  borderRadius: 999,
  background: SESSION_CHIP,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  border: 'none',
  cursor: 'pointer',
  color: 'var(--wa-sidebar-text)',
};

const bubble: React.CSSProperties = {
  borderRadius: 16,
  padding: '10px 14px',
};

const transcriptLabelCoach: React.CSSProperties = {
  fontSize: 'var(--wa-type-meta)',
  fontWeight: 700,
  color: 'var(--wa-accent)',
  textTransform: 'uppercase',
  letterSpacing: '0.05em',
  marginBottom: 4,
};

const transcriptLabelYou: React.CSSProperties = {
  fontSize: 'var(--wa-type-meta)',
  fontWeight: 700,
  color: SESSION_MUTED,
  textTransform: 'uppercase',
  letterSpacing: '0.05em',
  marginBottom: 4,
};

/* ============================================================ */
/* VIEW: RESUME STUDIO (BETA) — Career Studio                   */
/* ============================================================ */

/** Color band for the real structural score ring. */
function scoreBand(score: number): { color: string; label: string } {
  // Text-grade tokens: the band colours the 36px score and the ring on a light card (WAP-100).
  if (score >= 85) return { color: 'var(--wa-success-dark)', label: 'Interview-ready structure' };
  if (score >= 70) return { color: 'var(--wa-gold-dark)', label: 'Solid — a few fixes to go' };
  return { color: 'var(--wa-accent)', label: 'Needs work — start with the fixes below' };
}

function StudioPanel({ data, onResumeCoachNavigate, toolHrefs }: { data: ResumeStudioData; onResumeCoachNavigate: () => void; toolHrefs: ToolHrefMap }) {
  const t = useTranslations('memberWorkspace.ai');
  const tr = useTranslations('empty.resumeLoad');
  const loadStatus = data.loadStatus ?? (data.hasResume ? 'available' : 'absent');
  const hasResume = loadStatus === 'available';
  const confirmedAbsent = loadStatus === 'absent';
  const score =
    typeof data.structuralScore === 'number'
      ? Math.max(0, Math.min(100, Math.round(data.structuralScore)))
      : null;
  const issues = data.issues ?? [];
  const band = score !== null ? scoreBand(score) : null;

  // Ring geometry (r=52, stroke=11 → C≈326.7).
  const ringR = 52;
  const ringC = 2 * Math.PI * ringR;
  const ringOffset = score !== null ? ringC * (1 - score / 100) : ringC;

  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* crimson gradient banner */}
      <div
        className="wa-flex-col md:wa-flex-row"
        style={{
          background: 'linear-gradient(to bottom right, var(--wa-hero-crimson), var(--wa-hero-crimson-dark))',
          borderRadius: 24,
          padding: 'clamp(20px, 5vw, 28px)',
          color: 'var(--wa-on-hero)',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 16,
          boxShadow: ACCENT_CARD_SHADOW,
        }}
      >
        <div>
          <div
            style={{
              fontSize: 'var(--wa-type-meta)',
              fontWeight: 700,
              letterSpacing: '0.12em',
              textTransform: 'uppercase',
              color: 'var(--wa-on-hero)',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <FlaskConical size={13} aria-hidden="true" />
            Resume
            <Token label="BETA" size="sm" color="gray" />
          </div>
          <h2 className="h-font" style={{ fontSize: 'clamp(22px, 6vw, 30px)', marginTop: 4, fontWeight: 800, letterSpacing: '-0.03em' }}>
            Resume Studio
          </h2>
          <p style={{ fontSize: 'var(--wa-type-body)', color: 'var(--wa-on-hero)', marginTop: 4 }}>
            {hasResume
              ? 'Your instant structural read and top fixes — then full AI scoring, rewrites, and voice coaching.'
              : confirmedAbsent ? 'Add your resume to get an instant structural read, full AI scoring, and rewrites.' : tr('hubDescription')}
          </p>
        </div>
        <KitLinkButton
          href={hasResume ? toolHrefs['resume-studio'] + '?view=score' : toolHrefs['resume-studio']}
          label={hasResume ? 'Open full analysis' : confirmedAbsent ? 'Add résumé' : tr('openStudio')}
          variant="primary"
          size="sm"
          icon={confirmedAbsent ? <Upload size={14} aria-hidden="true" /> : <ArrowRight size={14} aria-hidden="true" />}
        />
      </div>

      <p className={workspaceStyles.context}>{t('resumeCoachContext')} <Link href={toolHrefs['resume-coach']} className="wa-page-action wa-kit-focus">{t('openResumeCoach')}</Link></p>
      <ResumeLoadNotice status={loadStatus} headingAs="h3" />
      {hasResume && score !== null ? (
        <>
          {/* score + fixes */}
          <div className="wa-grid wa-grid-cols-1 lg:wa-grid-cols-3 wa-gap-5">
            {/* real structural score ring */}
            <Card>
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center' }}>
              <h3 style={{ fontWeight: 800, fontSize: 'var(--wa-type-meta)', letterSpacing: '0.12em', textTransform: 'uppercase', color: 'var(--wa-muted)', marginBottom: 12 }}>
                Structure Score
              </h3>
              <div style={{ position: 'relative' }}>
                <svg width="150" height="150" viewBox="0 0 120 120" role="img" aria-label={`Structure score ${score} of 100`}>
                  <circle cx="60" cy="60" r={ringR} fill="none" stroke="var(--wa-track)" strokeWidth="11" />
                  <circle
                    cx="60"
                    cy="60"
                    r={ringR}
                    fill="none"
                    stroke={band?.color ?? 'var(--wa-gold-dark)'}
                    strokeWidth="11"
                    strokeLinecap="round"
                    strokeDasharray={ringC.toFixed(1)}
                    strokeDashoffset={ringOffset.toFixed(1)}
                    transform="rotate(-90 60 60)"
                  />
                </svg>
                <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
                  <span style={{ fontSize: 36, fontWeight: 800, color: band?.color ?? 'var(--wa-gold-dark)', fontVariantNumeric: 'tabular-nums' }}>{score}</span>
                  <span style={{ fontSize: 'var(--wa-type-meta)', fontWeight: 700, color: 'var(--wa-muted)', letterSpacing: '0.08em' }}>OF 100</span>
                </div>
              </div>
              <p style={{ fontSize: 'var(--wa-type-meta)', color: 'var(--wa-muted)', marginTop: 12 }}>
                {band?.label}. This is the instant structural read — run the full AI analysis for market &amp; skills-match scoring.
              </p>
              </div>
            </Card>

            {/* real top fixes */}
            <div className="lg:wa-col-span-2">
            <Card>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
                <h3 style={{ fontWeight: 800, fontSize: 18, letterSpacing: '-0.02em' }}>Top Fixes</h3>
                {issues.length > 0 ? (
                  <Token label={`${issues.length} found`} size="sm" color="pink" />
                ) : null}
              </div>
              {issues.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {issues.map((issue, i) => (
                    <IssueRow key={i} issue={issue} toolHrefs={toolHrefs} />
                  ))}
                </div>
              ) : (
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: 14, background: 'var(--wa-bg)', border: '1px solid var(--wa-border)', borderRadius: 16 }}>
                  <div style={{ width: 28, height: 28, borderRadius: 999, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, background: 'var(--wa-success-soft, rgba(74,155,79,0.12))', color: 'var(--wa-success)' }}>
                    <CheckCircle2 size={15} aria-hidden="true" />
                  </div>
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 'var(--wa-type-meta)' }}>No structural issues</div>
                    <div style={{ fontSize: 'var(--wa-type-meta)', color: 'var(--wa-muted)' }}>
                      Your formatting, bullets, and quantification look strong. Run the full analysis for market &amp; skills-coverage insights.
                    </div>
                  </div>
                </div>
              )}
            </Card>
            </div>
          </div>

          {/* go-deeper CTA + voice card */}
          <div className="wa-grid wa-grid-cols-1 lg:wa-grid-cols-3 wa-gap-5">
            <div className="lg:wa-col-span-2">
            <Card>
              <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
              <h3 style={{ fontWeight: 800, fontSize: 18, letterSpacing: '-0.02em', marginBottom: 6 }}>Full analysis</h3>
              <p style={{ fontSize: 'var(--wa-type-meta)', color: 'var(--wa-muted)', marginBottom: 16, lineHeight: 1.5 }}>
                Scores this resume against job-market keywords and O*NET skills, then rewrites weak bullets.
              </p>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 'auto' }}>
                <KitLinkButton href={toolHrefs['resume-studio'] + '?view=score'} label="Run full analysis" variant="primary" size="sm" icon={<Sparkles size={14} aria-hidden="true" />} />
                <KitLinkButton href={toolHrefs['resume-rewriter']} label="Rewrite a bullet" variant="secondary" size="sm" />
              </div>
              </div>
            </Card>
            </div>

            {/* Crimson "Talk it through" voice card → unified Resume Coach session */}
            <Link
              href="/dashboard/ai-tools/studio?tab=session&agent=resume"
              onNavigate={onResumeCoachNavigate}
              className="wa-kit-focus vs-hero-card"
              style={{
                textAlign: 'left',
                background: 'linear-gradient(to bottom right, var(--wa-hero-crimson), var(--wa-hero-crimson-dark))',
                color: 'var(--wa-on-hero)',
                borderRadius: 24,
                padding: 'clamp(20px, 5vw, 28px)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                cursor: 'pointer',
                border: 'none',
                boxShadow: ACCENT_CARD_SHADOW,
                textDecoration: 'none',
              }}
            >
              <div>
                <div style={{ padding: 12, width: 'fit-content', background: 'rgba(255,255,255,0.15)', borderRadius: 16, display: 'inline-flex' }}>
                  <Sparkles size={20} aria-hidden="true" />
                </div>
                <h3 style={{ fontWeight: 800, fontSize: 20, letterSpacing: '-0.02em', marginTop: 16 }}>Resume coach</h3>
                <p style={{ fontSize: 'var(--wa-type-meta)', color: 'var(--wa-on-hero)', marginTop: 4 }}>
                  Voice session with this resume loaded.
                </p>
              </div>
              <div style={{ marginTop: 16, display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--wa-type-meta)', fontWeight: 700 }}>
                <Mic size={13} aria-hidden="true" />
                Start voice session
              </div>
            </Link>
          </div>
        </>
      ) : confirmedAbsent ? (
        /* no resume on file — confirmed by the owned metadata read */
        <div className="wa-kit-card">
          <KitEmptyState
            title="No resume on file"
            description="Add a resume to see a structure score, top fixes, and keyword analysis."
            action={
              <Link href={toolHrefs['resume-studio']} className="wa-kit-cta wa-kit-focus hover:wa-opacity-90">
                <Upload size={14} aria-hidden="true" />
                Add resume
              </Link>
            }
          />
        </div>
      ) : null}
    </section>
  );
}

function IssueRow({ issue, toolHrefs }: { issue: ResumeStudioIssue; toolHrefs: ToolHrefMap }) {
  const { title, detail } = issue;
  return (
    <Card>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <div
          style={{
            width: 28,
            height: 28,
            borderRadius: 999,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
            background: 'var(--wa-accent-soft)',
            color: 'var(--wa-accent)',
          }}
        >
          <Sparkles size={13} aria-hidden="true" />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 'var(--wa-type-meta)' }}>{title}</div>
          <div style={{ fontSize: 'var(--wa-type-meta)', color: 'var(--wa-muted)' }}>{detail}</div>
        </div>
        <KitLinkButton href={toolHrefs['resume-rewriter']} label="Fix with AI" variant="primary" size="sm" />
      </div>
    </Card>
  );
}

/* ============================================================ */
/* VIEW: AI TOOLKIT HUB                                          */
/* ============================================================ */

type ToolTag = 'BETA' | 'VOICE';

interface ToolCard {
  Icon: LucideIcon;
  title: string;
  body: string;
  tag?: ToolTag;
  /** Real route this tool opens. */
  href: string;
}

interface ToolStep {
  n: number;
  /** Short path label (Resume / Interview / Profile). */
  label: string;
  title: string;
  tools: ToolCard[];
}

const TOOLKIT_STEPS: ToolStep[] = [
  {
    n: 1,
    label: 'Resume',
    title: 'Get applications ready',
    tools: [
      { Icon: FileText, title: 'Resume', body: 'Files, scoring, improvements, and your AI resume coach.', tag: 'BETA', href: TOOL_HREF['resume-studio'] },
      { Icon: MailOpen, title: 'Cover Letter', body: 'Tailored to any saved job in seconds.', href: TOOL_HREF['cover-letter'] },
      { Icon: CheckCircle2, title: 'Skill Checkpoints', body: "Verify what you've actually mastered.", href: TOOL_HREF['skill-checkpoints'] },
    ],
  },
  {
    n: 2,
    label: 'Interview',
    title: 'Prep and target the role',
    tools: [
      { Icon: AudioLines, title: 'Interviews', body: 'Prepare answers, practice with AI, record a mock, or assemble your prep bundle.', href: TOOL_HREF.interviews },
      { Icon: Search, title: 'Job Match Scorer', body: 'See how you match a specific job.', href: TOOL_HREF['job-match-scorer'] },
      { Icon: Network, title: 'Skill Mapper', body: 'Find skills employers want.', href: TOOL_HREF['skill-mapper'] },
      { Icon: Route, title: 'Training Bridge', body: 'Connect a saved target occupation to training options.', tag: 'BETA', href: TOOL_HREF['training-bridge'] },
    ],
  },
  {
    n: 3,
    label: 'Profile',
    title: 'Polish profile and strategy',
    tools: [
      { Icon: Linkedin, title: 'LinkedIn Headline', body: 'A headline recruiters stop on.', href: TOOL_HREF['linkedin-headline'] },
      { Icon: UserPen, title: 'LinkedIn About', body: 'Write your professional story.', href: TOOL_HREF['linkedin-about'] },
      { Icon: Search, title: 'Gap Analyzer', body: "See what's missing for a job.", href: TOOL_HREF['gap-analyzer'] },
      { Icon: MessagesSquare, title: 'Salary Negotiation', body: 'Practice asking for better pay.', href: TOOL_HREF['salary-negotiation'] },
      { Icon: Scale, title: 'Benefits Cliff Check', body: 'Will this offer leave you better off?', tag: 'BETA', href: TOOL_HREF['benefits-cliff'] },
    ],
  },
];

function ToolkitToolTag({ tag }: { tag: ToolTag }) {
  switch (tag) {
    case 'BETA':
      return <StatusTag tone="warn">Beta</StatusTag>;
    case 'VOICE':
      return <StatusTag tone="info">Voice</StatusTag>;
    default: {
      const _exhaustive: never = tag;
      return _exhaustive;
    }
  }
}

function ToolkitPanel({ toolHrefs }: { toolHrefs: ToolHrefMap }) {
  const [toolQuery, setToolQuery] = useState('');
  // Computed (not hardcoded) so the count can never drift from what's
  // actually rendered below as tools are added or removed from a step.
  const toolCount = TOOLKIT_STEPS.reduce((n, step) => n + step.tools.length, 0);
  const q = toolQuery.trim().toLowerCase();
  const filteredSteps = q
    ? TOOLKIT_STEPS.map((step) => ({
        ...step,
        tools: step.tools.filter((tool) =>
          `${tool.title} ${tool.body} ${step.label} ${step.title}`.toLowerCase().includes(q),
        ),
      })).filter((step) => step.tools.length > 0)
    : TOOLKIT_STEPS;

  return (
    <section className="wa-kit-toolkit" aria-label="All career tools">
      <header className="wa-kit-toolkit__intro">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <p className="wa-kit-toolkit__lede" style={{ margin: 0 }}>{toolCount} tools in three stages.</p>
          <input
            type="search"
            value={toolQuery}
            onChange={(e) => setToolQuery(e.target.value)}
            aria-label="Filter career tools"
            placeholder="Filter tools by name or goal…"
            className="wa-kit-focus"
            style={{
              minHeight: 40,
              width: '100%',
              maxWidth: 280,
              padding: '0 12px',
              borderRadius: 'var(--wa-radius-sm)',
              border: '1px solid var(--wa-border)',
              background: 'var(--wa-surface)',
              color: 'var(--wa-text)',
              fontSize: 'var(--wa-type-meta)',
            }}
          />
        </div>
        <nav aria-label="Job-search path">
          <ol className="wa-kit-toolkit-path">
            {TOOLKIT_STEPS.map((step) => (
              <li key={step.n} className="wa-kit-toolkit-path__item">
                <a className="wa-kit-toolkit-path__step wa-kit-focus" href={`#toolkit-stage-${step.n}`}>
                  <span className="wa-kit-toolkit-path__num" aria-hidden="true">
                    {step.n}
                  </span>
                  <span className="wa-kit-toolkit-path__copy">
                    <span className="wa-kit-toolkit-path__label">{step.label}</span>
                    <span className="wa-kit-toolkit-path__count">{step.tools.length} tools</span>
                  </span>
                </a>
              </li>
            ))}
          </ol>
        </nav>
      </header>

      <div className="wa-kit-toolkit-stages">
        {filteredSteps.map((step) => (
          <section
            key={step.n}
            id={`toolkit-stage-${step.n}`}
            className="wa-kit-toolkit-stage"
            aria-labelledby={`toolkit-stage-${step.n}-title`}
          >
            <header className="wa-kit-toolkit-stage__head">
              <span className="wa-kit-toolkit-stage__num" aria-hidden="true">
                {step.n}
              </span>
              <div className="wa-kit-toolkit-stage__titles">
                <h2 id={`toolkit-stage-${step.n}-title`} className="wa-kit-toolkit-stage__label">
                  {step.label}
                </h2>
                <p className="wa-kit-toolkit-stage__title">{step.title}</p>
              </div>
            </header>
            <ul className="wa-kit-toolkit-list">
              {step.tools.map((tool) => (
                <li key={tool.title}>
                  <ToolCardView tool={tool} toolHrefs={toolHrefs} />
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </section>
  );
}

function resolveToolHref(href: string, toolHrefs: ToolHrefMap): string {
  const key = (Object.keys(TOOL_HREF) as ToolHrefKey[]).find((candidate) => TOOL_HREF[candidate] === href);
  return key ? toolHrefs[key] : href;
}

function ToolCardView({ tool, toolHrefs }: { tool: ToolCard; toolHrefs: ToolHrefMap }) {
  const t = useTranslations('memberWorkspace');
  const { Icon, title: originalTitle, body: originalBody, tag, href } = tool;
  const title = href === TOOL_HREF.interviews ? t('interviews.title') : href === TOOL_HREF['resume-studio'] ? t('resume.metaTitle') : originalTitle;
  const body = href === TOOL_HREF.interviews ? t('ai.interviewDirectory') : href === TOOL_HREF['resume-studio'] ? t('ai.resumeDirectory') : href === TOOL_HREF['training-bridge'] ? t('ai.trainingDirectory') : originalBody;
  const destinationHref = resolveToolHref(href, toolHrefs);

  return (
    <Link href={destinationHref} className="wa-kit-toolkit-row wa-kit-focus">
      <span className="wa-kit-toolkit-row__icon" aria-hidden="true">
        <Icon size={18} />
      </span>
      <span className="wa-kit-toolkit-row__body">
        <span className="wa-kit-toolkit-row__title">{title}</span>
        {tag ? <ToolkitToolTag tag={tag} /> : null}
        <span className="wa-kit-toolkit-row__meta">{body}</span>
      </span>
      <ChevronRight size={18} aria-hidden="true" className="wa-kit-toolkit-row__chevron" />
    </Link>
  );
}

/* ============================================================ */
/* Orb / ring / equalizer keyframes — reduced-motion gated.      */
/* ============================================================ */

const ORB_CSS = `
@keyframes vsOrbPulse { 0%,100% { transform: scale(1); opacity: .9 } 50% { transform: scale(1.06); opacity: 1 } }
@keyframes vsRing { 0% { transform: scale(1); opacity: .5 } 100% { transform: scale(1.8); opacity: 0 } }
@keyframes vsEq { 0%,100% { height: 20% } 50% { height: 100% } }
@keyframes vsPulse { 0%,100% { opacity: 1 } 50% { opacity: .4 } }
.vs-orb-core { animation: vsOrbPulse 2.4s ease-in-out infinite; }
.vs-orb-ring { animation: vsRing 2.8s ease-out infinite; }
.vs-orb-ring.vs-d2 { animation-delay: .9s; }
.vs-orb-ring.vs-d3 { animation-delay: 1.8s; }
.vs-eqbar { height: 60%; animation: vsEq 1s ease-in-out infinite; }
.vs-dot { animation: vsPulse 1.6s ease-in-out infinite; }
.vs-focus-dark:focus-visible { outline: 2px solid transparent; outline-offset: 2px; box-shadow: var(--wa-focus-ring-on-dark); }

/* Micro-interactions — transform/opacity only, so they're cheap to composite
   and safe to disable wholesale under reduced motion below. */
.vs-tab-btn { transition: background-color 150ms ease; }
.vs-tab-btn:hover { background: rgba(255,255,255,0.08); }
.vs-hero-card { transition: transform 180ms ease; }
.vs-hero-card:hover { transform: translateY(-3px); }
.vs-hero-card:active { transform: scale(0.98); }
.vs-btn-solid { transition: transform 160ms ease, opacity 160ms ease; }
.vs-btn-solid:hover { opacity: 0.92; }
.vs-btn-solid:active { transform: scale(0.97); }

@media (prefers-reduced-motion: reduce) {
  .vs-orb-core, .vs-orb-ring, .vs-eqbar, .vs-dot { animation: none; }
  .vs-tab-btn, .vs-hero-card, .vs-btn-solid { transition: none; }
  .vs-hero-card:hover, .vs-hero-card:active, .vs-btn-solid:hover, .vs-btn-solid:active {
    transform: none;
    opacity: 1;
  }
}
`;
