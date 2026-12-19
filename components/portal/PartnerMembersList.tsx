'use client';

import { useMemo, useState } from 'react';
import PortalRecordLink from '@/components/portal/PortalRecordLink';
import { usePartnerReferralListContext } from '@/components/partner/usePartnerReferralListContext';
import { DataTable, StageTrack, type Column } from '@/components/portal/kit';
import { PIPELINE_STAGES_ORDERED, type PipelineStage } from '@/lib/pipeline/stage';
import PartnerEmptyState from '@/components/partner/PartnerEmptyState';
import PartnerStageBadge from '@/components/partner/PartnerStageBadge';
import { partnerDirectoryStage } from '@/lib/partner/memberStage';
import { partnerReferralsEmptyVariant } from '@/lib/partner/emptyState';

type PartnerMember = {
  id: string;
  fullName: string;
  stage: string;
  stageLabel: string;
  progress: number;
  programTitle: string;
  story: string;
  /** When this member was referred to WorkforceAP (shown instead of generic profile update date). */
  referredAtLabel: string;
  /** Same field the partner payout flow gates on; null when there's no placement yet. */
  placementVerified?: boolean | null;
};

/** Referral milestone order for the StageTrack column — shared with the pipeline stage model. */
const STAGE_ORDER = PIPELINE_STAGES_ORDERED;

function stageTrackIndex(stage: string): number {
  const idx = STAGE_ORDER.indexOf(stage as PipelineStage);
  return idx === -1 ? 0 : idx + 1;
}

export default function PartnerMembersList({ members }: { members: PartnerMember[] }) {
  const { search, stage, setSearch, setStage, clearDesktop: clearFilters } = usePartnerReferralListContext();

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return members.filter((member) => {
      if (stage !== 'all' && member.stage !== stage) return false;
      if (!q) return true;
      return [member.fullName, member.programTitle, member.story, member.stageLabel, member.referredAtLabel]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [members, search, stage]);
  // Rows are this partner's tenant-scoped referrals (lib/partner/referralBundle);
  // zero of them is "nobody referred yet", zero visible is the search / stage filter.
  const emptyVariant = partnerReferralsEmptyVariant({ total: members.length, visible: filtered.length });
  const PARTNER_PAGE_SIZE = 20;
  const [page, setPage] = useState(1);
  const safePage = Math.min(page, Math.max(1, Math.ceil(filtered.length / PARTNER_PAGE_SIZE)));
  const pageStart = (safePage - 1) * PARTNER_PAGE_SIZE;
  const pagedMembers = filtered.slice(pageStart, pageStart + PARTNER_PAGE_SIZE);

  const columns: Column<PartnerMember>[] = [
    {
      key: 'fullName',
      header: 'Member',
      render: (m) => (
        <PortalRecordLink
          href={`/partner/referred-members/${m.id}`}
          style={{ display: 'flex', flexDirection: 'column', gap: 2, textDecoration: 'none' }}
        >
          <span style={{ fontWeight: 700, fontSize: 13, color: 'var(--wa-text)' }}>{m.fullName}</span>
          <span style={{ fontSize: 13, color: 'var(--wa-muted)' }}>{m.story}</span>
        </PortalRecordLink>
      ),
    },
    {
      key: 'programTitle',
      header: 'Program',
      render: (m) => <span style={{ color: 'var(--wa-text)' }}>{m.programTitle}</span>,
    },
    {
      key: 'stage',
      header: 'Status',
      render: (m) => (
        <PartnerStageBadge stage={partnerDirectoryStage(m.stage, m.placementVerified)} />
      ),
    },
    {
      key: 'milestone',
      header: 'Milestone',
      render: (m) => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <StageTrack
            index={stageTrackIndex(m.stage)}
            total={STAGE_ORDER.length}
            tone={m.stage === 'placed' ? 'ok' : undefined}
            width={100}
          />
          <span style={{ fontSize: 13, color: 'var(--wa-muted)', fontVariantNumeric: 'tabular-nums' }}>
            {m.progress}%
          </span>
        </div>
      ),
    },
    {
      key: 'referredAtLabel',
      header: 'Referred',
      align: 'right',
      render: (m) => (
        <span style={{ fontSize: 13, color: 'var(--wa-muted)', fontVariantNumeric: 'tabular-nums' }}>
          {m.referredAtLabel}
        </span>
      ),
    },
  ];

  return (
    <section className="wa-flex wa-flex-col wa-gap-3">
      <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
        <input
          type="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
          placeholder="Search members, program, or status"
          aria-label="Search referred members by name, program, or status"
          className="wa-kit-focus"
          style={{
            minWidth: 260,
            flex: '1 1 280px',
            padding: '0.6rem 0.85rem',
            borderRadius: 'var(--wa-radius-sm)',
            border: '1px solid var(--wa-border)',
            background: 'var(--wa-surface)',
            color: 'var(--wa-text)',
            fontSize: 13,
          }}
        />
        <select
          value={stage}
          onChange={(e) => {
            setStage(e.target.value);
            setPage(1);
          }}
          aria-label="Filter by member journey stage"
          className="wa-kit-focus"
          style={{
            padding: '0.6rem 0.85rem',
            borderRadius: 'var(--wa-radius-sm)',
            border: '1px solid var(--wa-border)',
            background: 'var(--wa-surface)',
            color: 'var(--wa-text)',
            fontSize: 13,
          }}
        >
          <option value="all">All stages</option>
          <option value="applied">Applied</option>
          <option value="enrolled">Enrolled</option>
          <option value="in_training">In training</option>
          <option value="certified">Certified</option>
          <option value="placed">Placed</option>
        </select>
      </div>
      <p style={{ fontSize: 13, color: 'var(--wa-muted)' }}>
        {filtered.length > PARTNER_PAGE_SIZE
          ? `Showing ${pageStart + 1}–${Math.min(pageStart + PARTNER_PAGE_SIZE, filtered.length)} of ${filtered.length} members`
          : `${filtered.length} member${filtered.length !== 1 ? 's' : ''} shown`}
      </p>
      {emptyVariant !== null ? (
        emptyVariant === 'referrals' ? (
          <PartnerEmptyState variant="referrals" framed hideSecondary />
        ) : (
          <PartnerEmptyState variant="referralsFiltered" framed onPrimary={clearFilters} />
        )
      ) : (
        <DataTable<PartnerMember>
          columns={columns}
          rows={pagedMembers}
          rowKey={(m) => m.id}
          mobile="scroll"
          pagination={{
            page: safePage,
            pageSize: PARTNER_PAGE_SIZE,
            totalItems: filtered.length,
            onChange: setPage,
            label: 'Referred members pagination',
          }}
        />
      )}
    </section>
  );
}
