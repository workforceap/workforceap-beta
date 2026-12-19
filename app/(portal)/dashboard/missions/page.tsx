import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { buildPageMetadataAsync } from '@/app/seo';
import { getUser } from '@/lib/auth/server';
import { loadAssignedMissionProgress } from '@/lib/member/skillMissionAccess';
import { DesignSurface, KitEmptyState, PageOpener } from '@/components/portal/kit';
import SkillMissionPanel from '@/components/portal/SkillMissionPanel';
import { getActiveProgramForDashboard } from '@/lib/member/getActiveProgramForDashboard';
import { loadSkillMissionSummary } from '@/lib/member/skillMissions';
import {
  skillMissionEmptyState,
  skillMissionHeaderSentence,
  type SkillMissionEmptyState,
} from '@/lib/member/skillMissionEmptyState';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('skillMissions');
  return buildPageMetadataAsync({
    title: t('metaTitle'),
    description: t('metaDescription'),
    path: '/dashboard/missions',
  });
}

/**
 * No summary: `first` (no program — choose one) or `unavailable` (enrolled,
 * no catalog missions yet). Titled at h2 directly under the opener (WAP-123).
 */
function MissionsEmpty({ empty }: { empty: SkillMissionEmptyState }) {
  return (
    <div className="wa-kit-card">
      <KitEmptyState
        kind={empty.kind}
        tone={empty.tone}
        headingAs="h2"
        title={empty.title}
        description={empty.description}
        primaryAction={{ href: empty.primaryAction.href, label: empty.primaryAction.label }}
      />
    </div>
  );
}

export default async function SkillMissionsPage() {
  const user = await getUser();
  if (!user) redirect('/login?redirectTo=/dashboard/missions');

  const activeProgram = await getActiveProgramForDashboard({ userId: user.id });
  const assigned = activeProgram.activeProgramSlug
    ? await loadAssignedMissionProgress(user.id, activeProgram.activeProgramSlug) : null;
  const programSlug = assigned?.programSlug ?? null;
  const [summary, t] = await Promise.all([
    assigned ? loadSkillMissionSummary({ userId: user.id, ...assigned }) : null,
    getTranslations('skillMissions'),
  ]);
  return (
    <DesignSurface surface="warm">
      <div style={{ maxWidth: 1100, margin: '0 auto', padding: 'var(--wa-pad-sm)' }} className="wa-space-y-6">
        <PageOpener
          title={t('title')}
          meta={skillMissionHeaderSentence(summary, t)}
        />

        {summary ? (
          <SkillMissionPanel summary={summary} hideTitle />
        ) : (
          <MissionsEmpty empty={skillMissionEmptyState({ programSlug, programTitle: activeProgram.programTitle }, t)} />
        )}
      </div>
    </DesignSurface>
  );
}
