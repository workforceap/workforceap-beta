import { cleanup, render as rtlRender } from '@testing-library/react';
import type { ReactElement } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import en from '@/messages/en.json';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProgramBySlug, type ProgramCourse } from '@/lib/content/programs';
import { findCuratedCollection } from '@/lib/content/coursera/curatedCollections';
import { getProgramCoursesForCurriculumVersion } from '@/lib/member/curriculumAssignment';
import { buildLearningHubCourseProgress } from '@/lib/member/learningHubCourseProgress';
import LearningHubEnrolledCourses from './LearningHubEnrolledCourses';

/** The component reads its `empty.*` copy through next-intl, as the (portal) layout provides it. */
const render = (ui: ReactElement) => rtlRender(<NextIntlClientProvider locale="en" messages={en}>{ui}</NextIntlClientProvider>);

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/components/portal/kit/hooks/useAnnounce', () => ({ useAnnounce: () => vi.fn() }));
vi.mock('@/components/portal/TrackedCourseraLaunchLink', () => ({
  default: ({ children, href }: { href: string; children: ReactNode }) => <a href={href}>{children}</a>,
}));

const courses: ProgramCourse[] = [
  { slug: 'hardware-basics', name: 'Hardware basics', estimatedHours: 8, courseraCourseId: 'hw-1' },
  { slug: 'operating-systems', name: 'Operating systems', estimatedHours: 10, courseraCourseId: 'os-1' },
];

afterEach(cleanup);

describe('Net+/Sec+ provider path', () => {
  const programSlug = 'cybersecurity-professional-certificate-google';
  const program = getProgramBySlug(programSlug)!;
  const curriculumVersion = 'legacy-v1';
  const syllabus = getProgramCoursesForCurriculumVersion(program, curriculumVersion);
  const collection = findCuratedCollection('81uci')!.courses;
  const mapped = collection.filter(c => syllabus.some(s => s.courseraCourseId === c.courseId));
  const extra = collection.filter(c => !mapped.includes(c));
  const fact = ({ courseId }: typeof collection[number], overallProgress = 100, isCompleted = true) => ({
    programSlug, courseraCourseId: courseId, overallProgress, isCompleted, isRemovedFromProgram: false, courseGrade: null,
  });
  function panel(courseraProgress: ReturnType<typeof fact>[]) {
    const input = { programSlug, curriculumVersion, courses: syllabus, courseProgress: [], courseraProgress };
    const view = buildLearningHubCourseProgress(input);
    return render(<LearningHubEnrolledCourses programSlug={programSlug} programTitle={program.title}
      courses={syllabus} {...view} assessmentCompleted eligibilityApproved />);
  }

  it.each([[13, 72, mapped], [18, 100, collection]] as const)('counts unique provider courses: %i of 18', (count, pct, rows) => {
    const { container } = panel(rows.map(c => fact(c)));
    expect(container.textContent).toContain(`${count} of 18`);
    expect(container.querySelector('[role="progressbar"]')).toHaveAttribute('aria-valuenow', String(pct));
    expect(syllabus).toHaveLength(14);
    expect(container.querySelectorAll('[data-course-slug].training-course-card')).toHaveLength(18);
    expect(container.textContent).not.toContain('CompTIA Network+ and Security+ Exam Practice');
    expect(container.textContent).toContain('TWC');
    for (const c of extra) {
      expect(container.textContent).toContain(c.name);
      expect(container.querySelector(`a[href*="course=${c.slug}"]`)).toBeNull();
      expect(container.querySelector(`button[data-course-id="${c.courseId}"]`)).toBeNull();
    }
    expect(container.querySelector('a[href*="course=foundations-of-cybersecurity"]')).not.toBeNull();
  });

  it('distinguishes missing progress, zero and a start on the five additional courses', () => {
    const { container, unmount } = panel([]);
    expect(container.textContent).toContain('Progress unavailable');
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    unmount();
    const zero = panel([fact(extra[0]!, 0, false)]);
    expect(zero.container.querySelector('[role="progressbar"]')).toHaveAttribute('aria-valuenow', '0');
    zero.unmount();
    const partial = panel(extra.map(c => fact(c, 50, false)));
    expect(partial.container.textContent).toContain('0 of 18');
    expect(partial.container.textContent).toContain('50%');
    expect(partial.container.querySelector('[role="progressbar"]')).toHaveAttribute('aria-valuenow', '14');
  });

  it('keeps shared Network+ progress in the single-certificate assignment, not the combined path', () => {
    const single = 'comptia-network-professional-certificate';
    const shared = collection.find(c => findCuratedCollection('LVE2h')!.courses.some(s => s.courseId === c.courseId))!;
    const row = { ...fact(shared), programSlug: single, collectionId: 'LVE2h' };
    const { container } = panel([row]);
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    const singleCourses = getProgramCoursesForCurriculumVersion(getProgramBySlug(single)!, curriculumVersion);
    const view = buildLearningHubCourseProgress({ programSlug: single, curriculumVersion, courses: singleCourses,
      courseProgress: [], courseraProgress: [fact(shared)] });
    expect(view.providerPath).toBeUndefined();
    expect(view.completedSlugs).toEqual([]);
  });

  it.each([99, 100])('does not round an unconfirmed exam at %i percent up to a completed path', (pct) => {
    const { container } = panel([...collection.map(c => c.slug === 'comptia-security-701' ? fact(c, pct, false) : fact(c)), fact(collection.at(-1)!)]);
    expect(container.textContent).toContain('17 of 18');
    expect(container.querySelector('[role="progressbar"]')).toHaveAttribute('aria-valuenow', '99');
  });
});

describe('LearningHubEnrolledCourses course ids', () => {
  it('emits one DOM id per course slug', () => {
    render(
      <LearningHubEnrolledCourses
        programSlug="it-support-professional-certificate-ibm"
        programTitle="IT Support"
        courses={courses}
        completedSlugs={[]}
        assessmentCompleted
        eligibilityApproved
      />,
    );

    expect(document.querySelectorAll('#course-hardware-basics')).toHaveLength(1);
    expect(document.querySelectorAll('#course-operating-systems')).toHaveLength(1);
    const ids = [...document.querySelectorAll('[id^="course-"]')].map((node) => node.id);
    expect(ids).toEqual(['course-hardware-basics', 'course-operating-systems']);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('sends the enrolled-classes CTA to My Program, not the default dashboard', () => {
    const { getByRole } = render(
      <LearningHubEnrolledCourses
        programSlug="it-support-professional-certificate-ibm"
        programTitle="IT Support"
        courses={courses}
        completedSlugs={[]}
        assessmentCompleted
      />,
    );

    expect(getByRole('link', { name: 'Open My Program' })).toHaveAttribute('href', '/dashboard/program');
  });

  it('renders Open My Program as a kit ghost CTA with the kit focus ring, not a legacy .btn', () => {
    const { getByRole } = render(
      <LearningHubEnrolledCourses
        programSlug="it-support-professional-certificate-ibm"
        programTitle="IT Support"
        courses={courses}
        completedSlugs={[]}
        assessmentCompleted
      />,
    );

    const cta = getByRole('link', { name: 'Open My Program' });
    expect(cta).toHaveClass('wa-kit-cta', 'wa-kit-cta--ghost', 'wa-kit-focus');
    expect(cta).not.toHaveClass('btn');
    expect(cta).not.toHaveClass('btn-outline');
    expect(cta).not.toHaveClass('btn-sm');
  });
});
