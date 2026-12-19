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
import { normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';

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
      select: {
        courseProgress: {
          where: { status: 'COMPLETED' },
          select: { programSlug: true, courseSlug: true, courseId: true },
        },
        courseraCourseProgress: {
          where: { isCompleted: true, isRemovedFromProgram: false },
          select: { programSlug: true, courseraCourseId: true, courseraCourseSlug: true },
        },
      },
    }),
  ]);

  const programSlug = activeProgram.activeProgramSlug;
  const activeEnrollment = activeProgram.allEnrollments.find((enrollment) =>
    programSlug ? programSlugsEquivalent(enrollment.programSlug, programSlug) : false,
  ) ?? null;
  const curriculumVersion = activeEnrollment?.curriculumVersion ?? 'legacy-v1';
  const completedCourseSlugs = programSlug
    ? Array.from(new Set([
        ...(dbUser?.courseProgress
          .filter((row) => programSlugsEquivalent(row.programSlug, programSlug))
          .map((row) => row.courseSlug) ?? []),
        ...(dbUser?.courseraCourseProgress
          ?.filter((row) => programSlugsEquivalent(row.programSlug, programSlug) && row.courseraCourseSlug)
          .map((row) => row.courseraCourseSlug!) ?? []),
      ]))
    : [];
  const completedCourseraCourseIds = programSlug
    ? Array.from(new Set([
        ...(dbUser?.courseProgress
          .filter((row) => programSlugsEquivalent(row.programSlug, programSlug) && row.courseId)
          .map((row) => normalizeCourseraCourseId(row.courseId)) ?? []),
        ...(dbUser?.courseraCourseProgress
          ?.filter((row) => programSlugsEquivalent(row.programSlug, programSlug))
          .map((row) => normalizeCourseraCourseId(row.courseraCourseId)) ?? []),
      ].filter(Boolean)))
    : [];

  const [summary, t] = await Promise.all([
    loadSkillMissionSummary({
      userId: user.id,
      programSlug,
      curriculumVersion,
      completedCourseSlugs,
      completedCourseraCourseIds,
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

        {summary ? (
          <SkillMissionPanel summary={summary} hideTitle />
        ) : (
          <MissionsEmpty empty={skillMissionEmptyState({ programSlug, programTitle: activeProgram.programTitle }, t)} />
        )}
      </div>
    </DesignSurface>
  );
}

