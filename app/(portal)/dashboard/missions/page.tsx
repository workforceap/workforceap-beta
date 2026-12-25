import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { buildPageMetadataAsync } from '@/app/seo';
import { getUser } from '@/lib/auth/server';
import { prisma } from '@/lib/db/prisma';
import { DesignSurface, KitEmptyState, PageOpener } from '@/components/portal/kit';
import SkillMissionPanel from '@/components/portal/SkillMissionPanel';
import { getActiveProgramForDashboard } from '@/lib/member/getActiveProgramForDashboard';
import { loadSkillMissionSummary } from '@/lib/member/skillMissions';
import {
  skillMissionEmptyState,
  skillMissionHeaderSentence,
  type SkillMissionEmptyState,
} from '@/lib/member/skillMissionEmptyState';
import { programSlugsEquivalent } from '@/lib/content/programSlug';
import { missionProgressSelect } from '@/lib/member/missionCourseUnlock';
import { missionCompletionEvidenceWithLive } from '@/lib/member/skillMissionCompletion';
import { isReadOnlyPortalAuditHeader } from '@/lib/audit/readOnlyPortalAudit';
import { headers } from 'next/headers';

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

  const [activeProgram, dbUser] = await Promise.all([
    getActiveProgramForDashboard({ userId: user.id }),
    prisma.user.findUnique({
      where: { id: user.id },
      select: missionProgressSelect,
    }),
  ]);

  const programSlug = activeProgram.staffPreview ? null : activeProgram.activeProgramSlug;
  const activeEnrollment = activeProgram.allEnrollments.find((enrollment) =>
    programSlug ? programSlugsEquivalent(enrollment.programSlug, programSlug) : false,
  ) ?? null;
  const curriculumVersion = activeEnrollment?.curriculumVersion ?? 'legacy-v1';
  const evidence = dbUser && programSlug
    ? await missionCompletionEvidenceWithLive({
        programSlug,
        user: dbUser,
        userEmail: user.email,
        readOnlyAudit: isReadOnlyPortalAuditHeader(await headers()),
        curriculumVersion,
      })
    : { completedCourseSlugs: [] };

  const [summary, t] = await Promise.all([
    loadSkillMissionSummary({
      userId: user.id,
      programSlug,
      curriculumVersion,
      ...evidence,
    }),
    getTranslations('skillMissions'),
  ]);
  return (
    <DesignSurface surface="warm">
      <div style={{ maxWidth: 1100, margin: '0 auto', padding: 'var(--wa-pad-sm)' }} className="wa-space-y-6">
        <PageOpener
          title={t('title')}
          meta={skillMissionHeaderSentence(summary, t)}
        />

        {activeProgram.noProgram && programSlug ? (
          <div className="wa-kit-card" role="status">
            <strong>Your Coursera progress is saved.</strong>{' '}
            You can complete Skill Missions for your finished courses while a counselor finalizes your WorkforceAP program enrollment.
          </div>
        ) : null}

        {summary ? (
          <SkillMissionPanel summary={summary} hideTitle />
        ) : (
          <MissionsEmpty empty={skillMissionEmptyState({ programSlug, programTitle: activeProgram.programTitle }, t)} />
        )}
      </div>
    </DesignSurface>
  );
}

