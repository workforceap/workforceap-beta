import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { MessageSquare } from 'lucide-react';
import { Avatar } from '@/components/portal/kit/Avatar';
import type { AssignedCounselor } from '@/lib/member/counselorContext';

/**
 * "Your career advisor" card on the member home (Stitch member layout). It
 * renders only for a resolved, active counselor assignment
 * (`resolveAssignedCounselor`), so the Message button never routes to nobody.
 * It states no presence or availability: we don't record either.
 */
export default function MemberAdvisorCard({ advisor }: { advisor: AssignedCounselor | null | undefined }) {
  const t = useTranslations('dashboard');
  if (!advisor) return null;
  const initials = advisor.name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join('');
  return (
    <section
      className="wa-kit-card wa-kit-people-card"
      aria-labelledby="member-advisor-heading"
      data-testid="member-advisor-card"
      style={{ borderTop: '3px solid var(--wa-accent-fill)' }}
    >
      <p
        style={{
          margin: '0 0 10px',
          fontSize: 'var(--wa-type-meta)',
          fontWeight: 800,
          letterSpacing: '0.06em',
          textTransform: 'uppercase',
          color: 'var(--wa-accent-text)',
        }}
      >
        WorkforceAP Advisor
      </p>
      <div className="wa-kit-people-card__head">
        {advisor.avatar ? (
          <Avatar initials={initials || '?'} size={48} src={advisor.avatar} />
        ) : (
          <span className="wa-kit-people-card__avatar" aria-hidden="true">{initials || '?'}</span>
        )}
        <div>
          <h3 id="member-advisor-heading" className="wa-kit-people-card__name" style={{ overflowWrap: 'anywhere' }}>
            {advisor.name}
          </h3>
          <p className="wa-kit-people-card__role">{t('home.advisorRole')}</p>
        </div>
      </div>
      <Link
        href={advisor.messagingHref}
        className="wa-kit-cta wa-kit-cta--block wa-kit-focus hover:wa-opacity-90"
        style={{ marginTop: 16 }}
      >
        <MessageSquare size={18} aria-hidden />
        {t('home.messageAdvisor', { name: advisor.firstName })}
      </Link>
    </section>
  );
}
