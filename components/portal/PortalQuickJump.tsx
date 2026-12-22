'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Search } from 'lucide-react';
import { NAV_GROUP_LABELS, type NavGroup, type PortalNavItem, type PortalRole } from '@/lib/nav/portalNav';
import styles from './PortalQuickJump.module.css';

type QuickJumpEntry = {
  id: string;
  group: 'Quick actions' | 'Workspace pages';
  label: string;
  sublabel: string;
  badge: string;
  href: string;
  keywords: string;
};

type RoleShortcutSpec = {
  id: string;
  label: string;
  sublabel: string;
  badge: string;
  href: string;
};

type NavRouteMeta = {
  sublabel: string;
  badge: string;
};

const NAV_ROUTE_DESCRIPTIONS: Record<string, NavRouteMeta> = {
  // Member Portal
  '/dashboard': { sublabel: 'Your career track, weekly priorities, and next best action', badge: 'Home' },
  '/dashboard/program': { sublabel: 'View your enrolled syllabus, hours remaining, and launch Coursera', badge: 'Training' },
  '/dashboard/jobs': { sublabel: 'Browse open employer roles matched to WorkforceAP tracks', badge: 'Jobs' },
  '/dashboard/readiness': { sublabel: 'Track certification, resume, and hiring readiness milestones', badge: 'Progress' },
  '/dashboard/ai-tools': { sublabel: 'Voice coaches, Resume Studio, and the full AI career toolkit', badge: 'AI Hub' },
  '/dashboard/missions': { sublabel: 'Complete workplace scenarios for STAR stories and resume bullets', badge: 'Learning' },
  '/dashboard/program/start': { sublabel: 'Step-by-step onboarding, Coursera access, and exam voucher guide', badge: 'Roadmap' },
  '/dashboard/certifications': { sublabel: 'Upload earned certificates and track verification status', badge: 'Credentials' },
  '/dashboard/documents': { sublabel: 'Manage uploaded resumes, transcripts, and supporting files', badge: 'Files' },
  '/dashboard/career-brief': { sublabel: 'Personalized career roadmap, target roles, and salary benchmarks', badge: 'Plan' },
  '/dashboard/learning/wioa-qualification': { sublabel: 'Complete funding and WIOA eligibility intake questions', badge: 'Funding' },
  '/dashboard/job-applications': { sublabel: 'Track every submitted job application and interview stage', badge: 'Pipeline' },
  '/dashboard/resume': { sublabel: 'Score, rewrite, and tailor your resume for target roles', badge: 'Resume' },
  '/dashboard/counselor': { sublabel: 'Chat or speak with your AI Career Advisor anytime', badge: 'Advisor' },
  '/dashboard/learning': { sublabel: 'Explore learning pathways, modules, and skill progress', badge: 'Learning' },
  '/dashboard/learning/find-your-career': { sublabel: 'Match your interests and strengths to high-demand careers', badge: 'Discovery' },
  '/dashboard/assessment': { sublabel: 'Complete your baseline training readiness preassessment', badge: 'Assessment' },
  '/dashboard/referrals': { sublabel: 'Share WorkforceAP with friends and track referral invites', badge: 'Community' },
  '/dashboard/weekly-recap': { sublabel: 'Review your weekly study momentum, points, and completed steps', badge: 'Recap' },
  '/dashboard/messages': { sublabel: 'Direct messages and check-ins with your WorkforceAP counselor', badge: 'Inbox' },
  '/dashboard/resources': { sublabel: 'Career guides, templates, and community support resources', badge: 'Library' },
  '/dashboard/help': { sublabel: 'Get technical support, FAQs, and counselor assistance', badge: 'Support' },
  '/dashboard/guide': { sublabel: 'How to get the most out of your WorkforceAP member portal', badge: 'Guide' },
  '/dashboard/profile': { sublabel: 'Update your contact details, photo, notifications, and account', badge: 'Account' },

  // Counselor Portal
  '/counselor/today': { sublabel: 'Daily caseload priorities, pending approvals, and overdue replies', badge: 'Today' },
  '/counselor/sessions': { sublabel: 'Run and log live or walk-in advising sessions with members', badge: 'Sessions' },
  '/counselor/students': { sublabel: 'Full assigned member roster with training and readiness status', badge: 'Roster' },
  '/counselor/lab-reviews': { sublabel: 'Review submitted member labs and hands-on assignments', badge: 'Reviews' },
  '/counselor/messages': { sublabel: 'Member message threads and 48-hour SLA follow-up inbox', badge: 'Inbox' },
  '/counselor/placements': { sublabel: 'Record and verify member job offers and hired outcomes', badge: 'Outcomes' },
  '/counselor/notifications': { sublabel: 'Caseload alerts, milestone updates, and unread replies', badge: 'Alerts' },
  '/counselor/profile': { sublabel: 'Manage your counselor profile, availability, and preferences', badge: 'Account' },
  '/counselor/resources': { sublabel: 'Advising playbooks, outreach templates, and WIOA references', badge: 'Library' },
  '/counselor/guide': { sublabel: 'Step-by-step counselor workflow and caseload triage guide', badge: 'Guide' },

  // Partner Portal
  '/partner': { sublabel: 'Referral funnel snapshot, active learners, and placement highlights', badge: 'Overview' },
  '/partner/referred-members': { sublabel: 'Track referred learners from application through hiring', badge: 'Referrals' },
  '/partner/attention': { sublabel: 'Referred learners who need encouragement or follow-up', badge: 'Attention' },
  '/partner/impact': { sublabel: 'Verified completions, certifications, and placement outcomes', badge: 'Impact' },
  '/partner/guide': { sublabel: 'Referral links, QR codes, flyers, and co-enrollment best practices', badge: 'Guide' },
  '/partner/resources': { sublabel: 'Downloadable partner toolkits, one-pagers, and outreach assets', badge: 'Resources' },
  '/partner/messages': { sublabel: 'Direct coordination threads with WorkforceAP staff', badge: 'Inbox' },
  '/partner/settings': { sublabel: 'Organization details, team contacts, and notification settings', badge: 'Settings' },

  // Employer Portal
  '/employer': { sublabel: 'Hiring KPIs, candidate pipeline, and open role snapshot', badge: 'Overview' },
  '/employer/work-queue': { sublabel: 'New applicants today, 48h follow-ups, and active interviews', badge: 'Queue' },
  '/employer/jobs': { sublabel: 'Create, edit, and monitor your open WorkforceAP job postings', badge: 'Roles' },
  '/employer/candidates': { sublabel: 'Review certified applicants and AI-matched WorkforceAP talent', badge: 'Talent' },
  '/employer/messages': { sublabel: 'Direct messages with candidates and WorkforceAP talent staff', badge: 'Inbox' },
  '/employer/settings': { sublabel: 'Company profile, hiring team access, and billing preferences', badge: 'Settings' },
  '/employer/guide': { sublabel: 'How to post roles, review matched talent, and report hires', badge: 'Guide' },
};

function fallbackNavMeta(group: NavGroup): NavRouteMeta {
  const groupLabel = NAV_GROUP_LABELS[group];
  return {
    sublabel: groupLabel ? `Open in ${groupLabel}` : 'Open workspace destination',
    badge: groupLabel ?? 'Workspace',
  };
}

const ROLE_SHORTCUTS: Record<Exclude<PortalRole, 'admin'>, RoleShortcutSpec[]> = {
  member: [
    { id: 'ai-resume', label: 'AI Resume Studio', sublabel: 'Score, rewrite, and tailor your resume', badge: 'AI Tool', href: '/dashboard/resume' },
    { id: 'ai-coaches', label: 'Voice Coaches & Mock Interview', sublabel: 'Practice live behavioral & technical interviews', badge: 'Voice AI', href: '/dashboard/ai-tools' },
    { id: 'ai-cover', label: 'Cover Letter Generator', sublabel: 'Draft a role-tailored cover letter in seconds', badge: 'AI Tool', href: '/dashboard/ai-tools/cover-letter' },
    { id: 'ai-match', label: 'Job Match Scorer', sublabel: 'Check your fit against any open job posting', badge: 'AI Tool', href: '/dashboard/ai-tools/job-match-scorer' },
    { id: 'ai-gap', label: 'Skill Gap Analyzer', sublabel: 'Spot missing skills for your target role and how to close them', badge: 'AI Tool', href: '/dashboard/ai-tools/gap-analyzer' },
    { id: 'ai-linkedin', label: 'LinkedIn Headline & Bio', sublabel: 'Generate recruiter-ready LinkedIn headlines and summaries', badge: 'AI Tool', href: '/dashboard/ai-tools/linkedin-headline' },
    { id: 'ai-pitch', label: 'Elevator Pitch Builder', sublabel: 'Craft a confident 30-second introduction for interviews', badge: 'AI Tool', href: '/dashboard/ai-tools/elevator-pitch' },
    { id: 'ai-salary', label: 'Salary Negotiation Coach', sublabel: 'Practice negotiating offers with confidence', badge: 'AI Tool', href: '/dashboard/ai-tools/salary-negotiation' },
    { id: 'ai-history', label: 'Saved AI Outputs', sublabel: 'Reopen past resume rewrites, cover letters & feedback', badge: 'History', href: '/dashboard/ai-tools/history' },
    { id: 'missions', label: 'Skill Missions', sublabel: 'Complete hands-on workplace scenarios as courses finish', badge: 'Learning', href: '/dashboard/missions' },
    { id: 'readiness', label: 'My Career Readiness', sublabel: 'Track certification & hiring milestones', badge: 'Progress', href: '/dashboard/readiness' },
    { id: 'mentors', label: 'Find a Mentor', sublabel: 'Connect with WorkforceAP industry mentors', badge: 'Network', href: '/dashboard/mentors' },
  ],
  counselor: [
    { id: 'c-at-risk', label: 'At-Risk & AI Co-Pilot Triage', sublabel: 'Review signal-verified alerts & draft HITL outreach', badge: 'Triage', href: '/counselor/at-risk' },
    { id: 'c-students', label: 'Active Student Roster', sublabel: 'Browse assigned learners sorted by oldest activity', badge: 'Roster', href: '/counselor/students' },
    { id: 'c-today', label: 'Today Workspace', sublabel: 'Daily caseload priorities and pending replies', badge: 'Today', href: '/counselor/today' },
    { id: 'c-messages', label: 'Counselor Messages', sublabel: 'Direct member threads & SLA follow-ups', badge: 'Inbox', href: '/counselor/messages' },
    { id: 'c-placements', label: 'Placements & Hires', sublabel: 'Record and verify member job placements', badge: 'Outcomes', href: '/counselor/placements' },
  ],
  partner: [
    { id: 'p-referrals', label: 'Referred Members Roster', sublabel: 'Track referral enrollment, training, and placement stages', badge: 'Referrals', href: '/partner/referred-members' },
    { id: 'p-share', label: 'Referral Link, QR & Flyer Tools', sublabel: 'Copy partner referral links and shareable outreach assets', badge: 'Share', href: '/partner/guide#share-tools' },
    { id: 'p-outcomes', label: 'Partner Outcomes', sublabel: 'Cohort completion and verified placement summary', badge: 'Outcomes', href: '/partner/outcomes' },
  ],
  employer: [
    { id: 'e-post', label: 'Post a New Role', sublabel: 'Publish an open job to WorkforceAP certified talent', badge: 'Hiring', href: '/employer/jobs/new' },
    { id: 'e-apps', label: 'Candidate Applications', sublabel: 'Review applicants and advance interview stages', badge: 'Pipeline', href: '/employer/applications' },
    { id: 'e-matches', label: 'AI-Matched Candidates', sublabel: 'Browse candidates ranked by program & skill fit', badge: 'AI Match', href: '/employer/matches' },
    { id: 'e-jobs', label: 'Manage Open Roles', sublabel: 'Edit active postings and view applicant volume', badge: 'Roles', href: '/employer/jobs' },
  ],
  group: [],
};

export default function PortalQuickJump({
  portalRole,
  navItems,
  translateLabel,
  hideTrigger = false,
  variant = 'rail',
}: {
  portalRole: Exclude<PortalRole, 'admin'>;
  navItems: readonly PortalNavItem[];
  translateLabel: (label: string) => string;
  hideTrigger?: boolean;
  variant?: 'rail' | 'header';
}) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((prev) => !prev);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  const allItems = useMemo<QuickJumpEntry[]>(() => {
    const seenHrefs = new Set<string>();
    const list: QuickJumpEntry[] = [];

    for (const shortcut of ROLE_SHORTCUTS[portalRole] ?? []) {
      seenHrefs.add(shortcut.href);
      list.push({
        id: `shortcut:${shortcut.id}`,
        group: 'Quick actions',
        label: shortcut.label,
        sublabel: shortcut.sublabel,
        badge: shortcut.badge,
        href: shortcut.href,
        keywords: shortcut.href,
      });
    }

    for (const nav of navItems) {
      if (seenHrefs.has(nav.href)) continue;
      seenHrefs.add(nav.href);
      const translated = translateLabel(nav.label);
      const meta = NAV_ROUTE_DESCRIPTIONS[nav.href] ?? fallbackNavMeta(nav.group);
      list.push({
        id: `nav:${nav.href}`,
        group: 'Workspace pages',
        label: translated,
        sublabel: meta.sublabel,
        badge: meta.badge,
        href: nav.href,
        keywords: [nav.href, ...(nav.aliases ?? [])].join(' '),
      });
    }
    return list;
  }, [portalRole, navItems, translateLabel]);

  return (
    <>
      {!hideTrigger ? (
        <button
          type="button"
          className={
            variant === 'header'
              ? 'wa-hidden lg:wa-inline-flex wa-kit-focus'
              : 'portal-icon-btn wa-min-h-11 wa-min-w-11 wa-kit-focus'
          }
          onClick={() => setOpen(true)}
          aria-label="Quick jump to pages and AI tools"
          title="Quick jump (⌘K / Ctrl+K)"
          style={
            variant === 'header'
              ? {
                  alignItems: 'center',
                  gap: 8,
                  minHeight: 36,
                  padding: '0 12px',
                  borderRadius: 999,
                  border: '1px solid var(--wa-border)',
                  background: 'var(--wa-surface)',
                  color: 'var(--wa-muted)',
                  fontSize: 'var(--wa-type-meta)',
                  fontWeight: 600,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }
              : {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 'var(--wa-pad-sm)',
                  paddingInline: 'var(--wa-pad-sm)',
                  borderRadius: 'var(--wa-radius-sm)',
                  border: '1px solid var(--wa-border)',
                  background: 'var(--wa-surface)',
                  color: 'var(--wa-text)',
                  fontSize: 'var(--wa-type-meta)',
                  fontWeight: 500,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }
          }
        >
          <Search size={15} aria-hidden />
          <span>Jump to…</span>
          <kbd
            className="wa-hidden md:wa-inline"
            style={{
              color: 'inherit',
              fontSize: 'var(--wa-type-meta)',
              marginLeft: variant === 'rail' ? 'auto' : 2,
              opacity: 0.85,
            }}
          >
            ⌘K
          </kbd>
        </button>
      ) : null}
      {open ? (
        <PortalQuickJumpPalette
          items={allItems}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function PortalQuickJumpPalette({
  items,
  onClose,
}: {
  items: readonly QuickJumpEntry[];
  onClose: () => void;
}) {
  const router = useRouter();
  const listboxId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) =>
      `${item.label} ${item.sublabel} ${item.badge} ${item.keywords}`
        .toLowerCase()
        .includes(q),
    );
  }, [items, query]);

  const safeActiveIndex = filtered.length === 0 ? -1 : Math.min(activeIndex, filtered.length - 1);

  const quickActions = filtered.filter((item) => item.group === 'Quick actions');
  const workspacePages = filtered.filter((item) => item.group === 'Workspace pages');

  const navigate = (href: string) => {
    onClose();
    router.push(href);
  };

  let runningIndex = -1;

  return (
    <div
      className={styles.backdrop}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Quick jump"
        className={styles.dialog}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
            return;
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (filtered.length > 0) {
              setActiveIndex((prev) => (prev + 1) % filtered.length);
            }
            return;
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (filtered.length > 0) {
              setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
            }
            return;
          }
          if (e.key === 'Enter' && safeActiveIndex >= 0 && filtered[safeActiveIndex]) {
            e.preventDefault();
            navigate(filtered[safeActiveIndex]!.href);
          }
        }}
      >
        <div className={styles.searchBar}>
          <Search size={16} aria-hidden className={styles.searchIcon} />
          <input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-expanded="true"
            aria-controls={listboxId}
            aria-activedescendant={
              safeActiveIndex >= 0 && filtered[safeActiveIndex]
                ? `${listboxId}-${filtered[safeActiveIndex]!.id}`
                : undefined
            }
            aria-label="Jump to any page, AI tool, mission, or queue"
            placeholder="Jump to any page, AI tool, mission, or queue…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            className={`${styles.input} wa-kit-focus`}
          />
        </div>

        <ul id={listboxId} role="listbox" aria-label="Destinations" className={styles.list}>
          {filtered.length === 0 ? (
            <li className={styles.empty}>No matching destination</li>
          ) : (
            <>
              {quickActions.length > 0 ? (
                <>
                  <li role="presentation" className={styles.groupHeading}>
                    Quick actions
                  </li>
                  {quickActions.map((item) => {
                    runningIndex += 1;
                    const idx = runningIndex;
                    const active = idx === safeActiveIndex;
                    return (
                      <li key={item.id} role="presentation">
                        <button
                          id={`${listboxId}-${item.id}`}
                          type="button"
                          role="option"
                          aria-selected={active}
                          className={`${styles.option} ${active ? styles.optionActive : ''} wa-kit-focus`}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => navigate(item.href)}
                        >
                          <span className={styles.optionCopy}>
                            <span className={styles.optionLabel}>{item.label}</span>
                            <span className={styles.optionSublabel}>{item.sublabel}</span>
                          </span>
                          <span className={styles.badge}>{item.badge}</span>
                        </button>
                      </li>
                    );
                  })}
                </>
              ) : null}

              {workspacePages.length > 0 ? (
                <>
                  <li role="presentation" className={styles.groupHeading}>
                    Workspace pages
                  </li>
                  {workspacePages.map((item) => {
                    runningIndex += 1;
                    const idx = runningIndex;
                    const active = idx === safeActiveIndex;
                    return (
                      <li key={item.id} role="presentation">
                        <button
                          id={`${listboxId}-${item.id}`}
                          type="button"
                          role="option"
                          aria-selected={active}
                          className={`${styles.option} ${active ? styles.optionActive : ''} wa-kit-focus`}
                          onMouseEnter={() => setActiveIndex(idx)}
                          onClick={() => navigate(item.href)}
                        >
                          <span className={styles.optionCopy}>
                            <span className={styles.optionLabel}>{item.label}</span>
                            <span className={styles.optionSublabel}>{item.sublabel}</span>
                          </span>
                          <span className={styles.badge}>{item.badge}</span>
                        </button>
                      </li>
                    );
                  })}
                </>
              ) : null}
            </>
          )}
        </ul>

        <div className={styles.footer}>
          <span>↑↓ to navigate · Enter to open · Esc to close</span>
          <button type="button" className={`${styles.closeBtn} wa-kit-focus`} onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
