'use client';

import { useMemo, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import {
  DesignSurface,
  Avatar,
  FormField,
  KitEmptyState,
  PageOpener,
  StatusTag,
} from '@/components/portal/kit';
import { KitTablePager } from '@/components/portal/kit/KitTableShell';
import { MENTORS_MEMBER_EMPTY } from '@/lib/member/mentorsEmptyState';
import { KitLinkButton } from '@/components/portal/kit/KitLinkButton';
import styles from './memberPages.module.css';

/**
 * Member Portal — MENTOR BROWSE view.
 * Elevates the bespoke `.mentor-browse-card` grid to the Command Center kit
 * language (warm surface, kit cards, initials Avatar).
 *
 * Target route: app/(portal)/dashboard/mentors
 * Surface: warm (member-facing).
 */

export interface MentorSummary {
  id: string;
  fullName: string;
  title: string | null;
  company: string | null;
  industry: string | null;
}

export interface MemberMentorsKitProps {
  mentors: MentorSummary[];
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function MemberMentorsKit({ mentors }: MemberMentorsKitProps) {
  const empty = mentors.length === 0;
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const MENTORS_PAGE_SIZE = 12;

  const filteredMentors = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return mentors;
    return mentors.filter((m) =>
      `${m.fullName} ${m.title ?? ''} ${m.company ?? ''} ${m.industry ?? ''}`.toLowerCase().includes(q),
    );
  }, [mentors, search]);

  const safePage = Math.min(page, Math.max(1, Math.ceil(filteredMentors.length / MENTORS_PAGE_SIZE)));
  const pagedMentors = filteredMentors.slice(
    (safePage - 1) * MENTORS_PAGE_SIZE,
    safePage * MENTORS_PAGE_SIZE,
  );

  return (
    <DesignSurface surface="warm">
      <div style={{ maxWidth: 1100, margin: '0 auto', padding: 'var(--wa-pad-sm)' }} className="wa-space-y-6">
        <PageOpener
          title="Find a mentor"
          meta={empty ? MENTORS_MEMBER_EMPTY.lede : 'Browse WorkforceAP mentors and request a session with someone in your field.'}
          aside={
            empty ? (
              <StatusTag tone={MENTORS_MEMBER_EMPTY.statusTone}>{MENTORS_MEMBER_EMPTY.statusLabel}</StatusTag>
            ) : undefined
          }
        />

        {empty ? (
          <div className="wa-kit-card">
            <KitEmptyState
              kind={MENTORS_MEMBER_EMPTY.kind}
              title={MENTORS_MEMBER_EMPTY.title}
              description={MENTORS_MEMBER_EMPTY.description}
              primaryAction={MENTORS_MEMBER_EMPTY.primaryCta}
              secondaryAction={MENTORS_MEMBER_EMPTY.secondaryCta}
            />
          </div>
        ) : (
          <div data-kit-list="" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {mentors.length > 4 ? (
              <div style={{ maxWidth: 28 * 16 }}>
                <FormField
                  label="Search mentors"
                  type="search"
                  placeholder="Name, title, company, or industry…"
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setPage(1);
                  }}
                />
              </div>
            ) : null}
            {filteredMentors.length === 0 ? (
              <div className="wa-kit-card">
                <KitEmptyState
                  kind="filtered"
                  title="No matching mentors"
                  description="Try another industry, company, or role keyword."
                  primaryAction={{ label: 'Clear search', onClick: () => { setSearch(''); setPage(1); } }}
                />
              </div>
            ) : (
              <>
                <div className={styles.peopleGrid}>
                  {pagedMentors.map((mentor) => (
                    <section key={mentor.id} className={`wa-kit-card ${styles.personCard}`} aria-label={mentor.fullName}>
                      <div className={styles.personCardHead}>
                        <Avatar initials={initialsOf(mentor.fullName)} size={44} />
                        <div style={{ minWidth: 0 }}>
                          <p className={styles.personCardName}>{mentor.fullName}</p>
                          {mentor.title ? <p className={styles.personCardRole}>{mentor.title}</p> : null}
                        </div>
                      </div>
                      {mentor.company || mentor.industry ? (
                        <div className="wa-flex wa-items-center wa-justify-between wa-gap-2" style={{ flexWrap: 'wrap' }}>
                          {mentor.company ? <span className="wa-kit-meta">{mentor.company}</span> : <span />}
                          {mentor.industry ? <span className="wa-kit-chip wa-kit-chip--blue">{mentor.industry}</span> : null}
                        </div>
                      ) : null}
                      <div className={styles.personCardFoot}>
                        <KitLinkButton
                          href={`/dashboard/mentors/${mentor.id}`}
                          label="Request session"
                          variant="primary"
                          size="sm"
                          endContent={<ArrowRight size={12} aria-hidden="true" />}
                          style={{ width: '100%' }}
                        />
                      </div>
                    </section>
                  ))}
                </div>
                <KitTablePager
                  pagination={{
                    page: safePage,
                    pageSize: MENTORS_PAGE_SIZE,
                    totalItems: filteredMentors.length,
                    onChange: setPage,
                    label: 'Mentors directory pagination',
                  }}
                />
              </>
            )}
          </div>
        )}
      </div>
    </DesignSurface>
  );
}
