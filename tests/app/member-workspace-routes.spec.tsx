import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getProgramCoursesForCurriculumVersion } from '@/lib/member/curriculumAssignment';
import { programSlugReadCandidates } from '@/lib/content/programSlug';

const mocks = vi.hoisted(() => ({ findUser: vi.fn(), getUser: vi.fn() }));
const progress = vi.hoisted(() => ({
  courseProgress: { findMany: vi.fn(async () => []) },
  courseraCourseProgress: { findMany: vi.fn(async () => []) },
}));
vi.mock('next/navigation', () => ({ redirect: (href: string) => { throw new Error(`redirect:${href}`); } }));
vi.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));
vi.mock('@/lib/auth/server', () => ({ getUser: mocks.getUser }));
vi.mock('@/lib/db/prisma', () => ({
  prisma: {
    user: { findUnique: mocks.findUser },
    pathwayStepProgress: { findMany: async () => [] },
    $transaction: (run: (tx: typeof progress) => unknown) => run(progress),
  },
}));
vi.mock('@/lib/member/curriculumAssignment', { spy: true });
vi.mock('@/lib/member/skillMissions', () => ({ loadSkillMissionSummary: async () => null }));
vi.mock('@/lib/coursera/memberSkillsetProgress', () => ({ loadMemberSkillsetProgress: async () => [] }));
vi.mock('@/components/portal/LearningHubEnrolledCourses', () => ({ default: () => null }));
vi.mock('@/components/portal/SkillMissionPanel', () => ({ default: () => null }));
vi.mock('@/components/portal/FindYourCareerSection', () => ({ default: () => null }));
vi.mock('@/components/portal/VoiceCoachLauncherCard', () => ({ default: () => null }));
vi.mock('@/components/portal/LearningHubDestinationCards', () => ({ default: () => null }));
import type { LearningPathway } from '@/lib/content/learningPathways';
import LearningPathCard from '@/components/portal/LearningPathCard';
import LearningPage from '@/app/(portal)/dashboard/learning/page';
import LearningHubEnrolledCourses from '@/components/portal/LearningHubEnrolledCourses';
import { MemberTrainingNav } from '@/components/portal/MemberCareerSteps';
import StudioRedirect from '@/app/(portal)/dashboard/ai-tools/resume-studio/page';
import ScoreRedirect from '@/app/(portal)/dashboard/ai-tools/resume-analysis/page';
import RewriteRedirect from '@/app/(portal)/dashboard/ai-tools/resume-rewriter/page';
import CoachRedirect from '@/app/(portal)/dashboard/ai-tools/resume-coach/page';

const primary = 'it-support-professional-certificate-ibm';
const secondary = 'data-analytics-professional-certificate-google';
const secondaryAlias = 'management-and-data-analyst-professional-certificate-google-ibm';
function findProps(node: React.ReactNode, type: unknown): Record<string, unknown> | undefined {
  if (!React.isValidElement(node)) return undefined;
  const props = node.props as { children?: React.ReactNode };
  if (node.type === type) return props;
  for (const child of React.Children.toArray(props.children)) {
    const found = findProps(child, type); if (found) return found;
  }
}
function memberWithSecondary(programSlug = secondary, curriculumVersion = '2026-approved-v2') {
  return {
    organizationId: 'owned-org', enrolledProgram: primary, assessmentCompleted: true, courseraEnrollmentApproved: true,
    courseEnrollments: [
      { id: 'primary', programSlug: primary, isPrimary: true, curriculumVersion: 'legacy-v1', enrolledAt: new Date('2026-01-01') },
      { id: 'secondary', programSlug, isPrimary: false, curriculumVersion, enrolledAt: new Date('2026-02-01') },
    ],
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.getUser.mockResolvedValue({ id: 'owned-member' });
  mocks.findUser.mockResolvedValue(memberWithSecondary());
});

describe('member workspace route context', () => {
  it('passes the selected owned secondary enrollment and its pinned curriculum through the Learning Hub', async () => {
    const page = await LearningPage({ searchParams: Promise.resolve({ program: secondary }) });
    expect(mocks.findUser).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'owned-member' } }));
    expect(getProgramCoursesForCurriculumVersion).toHaveBeenCalledWith(expect.objectContaining({ slug: secondary }), '2026-approved-v2');
    const where = { userId: 'owned-member', programSlug: { in: programSlugReadCandidates(secondary) } };
    expect(progress.courseProgress.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ where }));
    expect(progress.courseraCourseProgress.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { ...where, organizationId: 'owned-org' },
    }));
    expect(findProps(page, LearningHubEnrolledCourses)).toEqual(expect.objectContaining({ programSlug: secondary, assessmentCompleted: true, eligibilityApproved: true }));
    expect(findProps(page, MemberTrainingNav)).toEqual(expect.objectContaining({ current: 'learning', programSlug: secondary }));
  });
  it('shows the pinned secondary pathway for a canonical URL and a historical enrollment alias', async () => {
    mocks.findUser.mockResolvedValueOnce(memberWithSecondary(secondaryAlias));
    const page = await LearningPage({ searchParams: Promise.resolve({ program: secondary }) });
    const pathway = findProps(page, LearningPathCard)?.pathway as LearningPathway;
    expect(pathway.id).toBe(secondary);
    expect(pathway.steps[2]).toBe('Project, Stakeholder, and Requirements Management Fundamentals');
    expect(pathway.steps).toHaveLength(11);
    expect(pathway.steps).not.toContain('Introduction to Data Analytics');
    expect(findProps(page, LearningHubEnrolledCourses)?.courses).toHaveLength(11);
  });
  it('keeps legacy steps when a historical URL selects the canonical secondary enrollment', async () => {
    mocks.findUser.mockResolvedValueOnce(memberWithSecondary(secondary, 'legacy-v1'));
    const page = await LearningPage({ searchParams: Promise.resolve({ program: secondaryAlias }) });
    const pathway = findProps(page, LearningPathCard)?.pathway as LearningPathway;
    expect(pathway.id).toBe(secondary);
    expect(pathway.steps).toHaveLength(13);
    expect(pathway.steps[2]).toBe('Introduction to Data Analytics');
  });
  const unowned = 'cybersecurity-professional-certificate-google';
  it.each([undefined, 'foreign-program', unowned])('falls back to the primary pathway for %s', async (program) => {
    const page = await LearningPage({ searchParams: Promise.resolve({ program }) });
    const pathway = findProps(page, LearningPathCard)?.pathway as LearningPathway;
    expect(pathway.id).toBe(primary);
    expect(pathway.steps).toHaveLength(10);
    expect(pathway.steps[0]).toBe('Introduction to Technical Support');
    expect(getProgramCoursesForCurriculumVersion).toHaveBeenCalledWith(expect.objectContaining({ slug: primary }), 'legacy-v1');
    expect(progress.courseraCourseProgress.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { userId: 'owned-member', organizationId: 'owned-org', programSlug: { in: [primary] } },
    }));
    expect(findProps(page, LearningHubEnrolledCourses)).toEqual(expect.objectContaining({ programSlug: primary }));
  });
  it.each([[ScoreRedirect, 'score'], [RewriteRedirect, 'rewrite'], [CoachRedirect, 'coach']] as const)('preserves legacy resume route context for %s', async (page, view) => {
    await expect(page({ searchParams: Promise.resolve({ regenerateFrom: 'saved-old', role: 'Support', tag: ['a', 'b'] }) })).rejects.toThrow(`redirect:/dashboard/resume?regenerateFrom=saved-old&role=Support&tag=a&tag=b&view=${view}`);
  });
  it('preserves the legacy Studio default and a selected coach view', async () => {
    await expect(StudioRedirect({})).rejects.toThrow('redirect:/dashboard/resume?view=score');
    await expect(StudioRedirect({ searchParams: Promise.resolve({ view: 'coach', source: 'history' }) })).rejects.toThrow('redirect:/dashboard/resume?view=coach&source=history');
  });
});
