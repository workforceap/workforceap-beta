'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Search } from 'lucide-react';
import { CommandPalette, CommandPaletteInput } from '@astryxdesign/core/CommandPalette';
import { Badge } from '@astryxdesign/core/Badge';
import { Text } from '@astryxdesign/core/Text';
import { Button } from '@astryxdesign/core/Button';
import type { SearchableItem, SearchSource } from '@astryxdesign/core/Typeahead';
import type { PortalNavItem, PortalRole } from '@/lib/nav/portalNav';

type QuickJumpItem = SearchableItem<{
  group: string;
  sublabel?: string;
  badge?: string;
  href: string;
}>;

type RoleShortcutSpec = {
  id: string;
  label: string;
  sublabel: string;
  badge: string;
  href: string;
};

const ROLE_SHORTCUTS: Record<Exclude<PortalRole, 'admin'>, RoleShortcutSpec[]> = {
  member: [
    { id: 'ai-resume', label: 'AI Resume Studio', sublabel: 'Score, rewrite, and tailor your resume', badge: 'AI Tool', href: '/dashboard/resume' },
    { id: 'ai-coaches', label: 'Voice Coaches & Mock Interview', sublabel: 'Practice live behavioral & technical interviews', badge: 'Voice AI', href: '/dashboard/ai-tools' },
    { id: 'ai-cover', label: 'Cover Letter Generator', sublabel: 'Draft a role-tailored cover letter in seconds', badge: 'AI Tool', href: '/dashboard/ai-tools/cover-letter' },
    { id: 'ai-match', label: 'Job Match Scorer', sublabel: 'Check your fit against any open job posting', badge: 'AI Tool', href: '/dashboard/ai-tools/job-match-scorer' },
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

  const allItems = useMemo<QuickJumpItem[]>(() => {
    const seenHrefs = new Set<string>();
    const list: QuickJumpItem[] = [];

    for (const shortcut of ROLE_SHORTCUTS[portalRole] ?? []) {
      seenHrefs.add(shortcut.href);
      list.push({
        id: `shortcut:${shortcut.id}`,
        label: shortcut.label,
        auxiliaryData: {
          group: 'Quick actions',
          sublabel: shortcut.sublabel,
          badge: shortcut.badge,
          href: shortcut.href,
        },
      });
    }

    for (const nav of navItems) {
      if (seenHrefs.has(nav.href)) continue;
      seenHrefs.add(nav.href);
      const translated = translateLabel(nav.label);
      list.push({
        id: `nav:${nav.href}`,
        label: translated,
        auxiliaryData: {
          group: 'Navigation',
          sublabel: nav.href,
          badge: 'Page',
          href: nav.href,
        },
      });
    }
    return list;
  }, [portalRole, navItems, translateLabel]);

  const searchSource = useMemo<SearchSource<QuickJumpItem> & { resolveHref(id: string): string | undefined }>(() => {
    const byId = new Map(allItems.map((item) => [item.id, item]));
    return {
      bootstrap: () => allItems,
      resolveHref: (id: string) => byId.get(id)?.auxiliaryData?.href,
      async search(query: string) {
        const q = query.trim().toLowerCase();
        if (!q) return allItems;
        return allItems.filter((item) =>
          `${item.label} ${item.auxiliaryData?.sublabel ?? ''} ${item.auxiliaryData?.badge ?? ''}`
            .toLowerCase()
            .includes(q),
        );
      },
    };
  }, [allItems]);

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
          open={open}
          setOpen={setOpen}
          searchSource={searchSource}
        />
      ) : null}
    </>
  );
}

function PortalQuickJumpPalette({
  open,
  setOpen,
  searchSource,
}: {
  open: boolean;
  setOpen: (open: boolean) => void;
  searchSource: SearchSource<QuickJumpItem> & { resolveHref(id: string): string | undefined };
}) {
  const router = useRouter();
  return (
    <CommandPalette<QuickJumpItem>
      isOpen={open}
      onOpenChange={setOpen}
      searchSource={searchSource}
      label="Quick jump"
      width="min(38rem, calc(100vw - 2rem))"
      maxHeight="min(28rem, calc(100dvh - 2rem))"
      footer={<Button label="Close" variant="ghost" onClick={() => setOpen(false)} />}
      input={<CommandPaletteInput placeholder="Jump to any page, AI tool, mission, or queue…" />}
      emptyBootstrapText="Select a destination or type to filter"
      emptySearchText="No matching destination"
      onValueChange={(id) => {
        const href = searchSource.resolveHref(id);
        if (!href) return;
        setOpen(false);
        router.push(href);
      }}
      renderItem={(item) => (
        <>
          <span style={{ flex: 1, minWidth: 0 }}>
            <Text type="body" maxLines={1}>
              {item.label}
            </Text>
            {item.auxiliaryData?.sublabel ? (
              <Text type="supporting" size="sm" maxLines={1}>
                {item.auxiliaryData.sublabel}
              </Text>
            ) : null}
          </span>
          {item.auxiliaryData?.badge ? <Badge label={item.auxiliaryData.badge} /> : null}
        </>
      )}
    />
  );
}
