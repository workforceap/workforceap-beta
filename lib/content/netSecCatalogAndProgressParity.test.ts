import assert from 'node:assert/strict';
import test from 'node:test';

import { getProgramBySlug, PROGRAMS } from '@/lib/content/programs';
import { CURATED_COLLECTIONS } from '@/lib/content/coursera/curatedCollections';
import { DISCOVERED_COURSERA_PROGRAMS } from '@/lib/content/courseraDiscoveredCatalog';
import {
  LEGACY_CURRICULUM_VERSION,
  normalizeCourseraCourseId,
} from '@/lib/content/programCurriculumManifest';
import { getSkillMissionDefinitionsForProgram } from '@/lib/content/skillMissionCatalog';
import { reconcileProgramProgress } from '@/lib/coursera/progressReconciliation';
import { buildLearningHubCourseProgress } from '@/lib/member/learningHubCourseProgress';
import { resolveSkillMissionsForCurriculum } from '@/lib/member/skillMissionCurriculum';
import { JOB_READY_TRAINING_PCT } from '@/lib/member/trainingProgress';
import { PROGRAM_SYLLABI } from '../../shared/programSyllabi';

const NET_SEC_SLUG = 'cybersecurity-professional-certificate-google';

// These five courses existed in Coursera collection 81uci but were omitted or
// collapsed in the 14-row TWC PDF. Their progress must now count toward X / 18.
const FORMERLY_MISSING_FIVE = [
  { slug: 'automate-cybersecurity-tasks-with-python', courseId: '7LHOTGUJEe21jBLFGcIQ1w' },
  { slug: 'linux-and-sql', courseId: 'h_qSTmUJEe21jBLFGcIQ1w' },
  { slug: 'detection-and-response', courseId: '3obxa2UJEe2NnA4jep2fLw' },
  { slug: 'comptia-network', courseId: '_jlsu7N_EfChNw6iIZDwyw' },
  { slug: 'comptia-security-701', courseId: 'bfGb13eJEe-cBRK_mZB3Bw' },
] as const;

// Programs whose legacy mission catalog still contains a course retired by
// Coursera / excluded from the live syllabus (documented exceptions only).
const KNOWN_ORPHAN_MISSIONS = new Map<string, readonly string[]>([
  ['comptia-a-professional-certificate', ['comptia-a-course-3']],
  ['data-analytics-professional-certificate-google', ['data-analytics-course-7']],
  [
    'data-science-professional-certificate-ibm',
    [
      'data-science-course-2',
      'data-science-course-3',
      'data-science-course-5',
      'data-science-course-10',
    ],
  ],
  // Coursera dropped "Make the Sale: Build, Launch, and Manage E-commerce Stores"
  // from pzskj; keep the immutable legacy event key documented here rather than deleting it.
  ['digital-marketing-e-commerce-google', ['marketing-course-6']],
  // WAP-76: UX course 6 was dropped from Coursera h0Rk9; approved-v2 mission
  // resolution keeps ux-design-course-6 excluded in skillMissionCurriculum.test.ts.
  ['ux-design-professional-certificate-google', ['ux-design-course-6']],
]);

test('Net+Sec+ app catalog matches all 18 Coursera 81uci courses in order and sums to 160 hours', () => {
  const program = getProgramBySlug(NET_SEC_SLUG);
  assert.ok(program);
  assert.equal(program.curriculumMigrationPending, false);
  assert.equal(program.courses.length, 18);
  assert.equal(program.courses.reduce((sum, course) => sum + course.estimatedHours, 0), 160);

  const collection = CURATED_COLLECTIONS.find((row) => row.collectionId === '81uci');
  const discovered = DISCOVERED_COURSERA_PROGRAMS[NET_SEC_SLUG];
  assert.ok(collection && discovered);
  assert.equal(collection.courses.length, 18);
  assert.equal(discovered.courses.length, 18);

  assert.deepEqual(
    program.courses.map((course) => ({
      slug: course.slug,
      courseId: normalizeCourseraCourseId(course.courseraCourseId),
    })),
    collection.courses.map((course) => ({
      slug: course.slug,
      courseId: normalizeCourseraCourseId(course.courseId),
    })),
  );

  // TWC filing stays locked to the 14-row PDF for /programs/price-list and billing.
  assert.equal(PROGRAM_SYLLABI[NET_SEC_SLUG].courses.length, 14);
  assert.equal(PROGRAM_SYLLABI[NET_SEC_SLUG].totalHours, 160);
});

test('Net+Sec+ progress uses denominator 18, credits all 5 previously dropped courses, and reaches 100%', () => {
  const program = getProgramBySlug(NET_SEC_SLUG)!;
  const formerlyMissingIds = new Set<string>(FORMERLY_MISSING_FIVE.map((row) => row.courseId));
  const sharedThirteen = program.courses.filter(
    (course) => !formerlyMissingIds.has(normalizeCourseraCourseId(course.courseraCourseId)),
  );
  assert.equal(sharedThirteen.length, 13);

  // 10 of 18 completed must read 56% (< 70% job-ready), never the inflated 10/14 = 71%.
  const tenDone = reconcileProgramProgress({
    validatedCourses: program.courses,
    localRows: sharedThirteen.slice(0, 10).map((course) => ({
      courseSlug: course.slug,
      courseId: course.courseraCourseId ?? null,
      percentComplete: 100,
      status: 'COMPLETED' as const,
    })),
  });
  assert.equal(tenDone.totalCourses, 18);
  assert.equal(tenDone.completedCount, 10);
  assert.equal(tenDone.programPercent, 56);
  assert.ok(tenDone.programPercent < JOB_READY_TRAINING_PCT);
  assert.equal(tenDone.allComplete, false);

  // 13 of 18 completed must read 72%, never the inflated 13/14 = 93%.
  const thirteenDone = reconcileProgramProgress({
    validatedCourses: program.courses,
    localRows: sharedThirteen.map((course) => ({
      courseSlug: course.slug,
      courseId: course.courseraCourseId ?? null,
      percentComplete: 100,
      status: 'COMPLETED' as const,
    })),
  });
  assert.equal(thirteenDone.totalCourses, 18);
  assert.equal(thirteenDone.completedCount, 13);
  assert.equal(thirteenDone.programPercent, 72);
  assert.equal(thirteenDone.allComplete, false);

  // Completing only the 5 previously uncredited courses must increase progress from 0% to 5/18 (28%).
  const onlyFiveDone = reconcileProgramProgress({
    validatedCourses: program.courses,
    localRows: FORMERLY_MISSING_FIVE.map((row) => ({
      courseSlug: row.slug,
      courseId: row.courseId,
      percentComplete: 100,
      status: 'COMPLETED' as const,
    })),
  });
  assert.equal(onlyFiveDone.completedCount, 5);
  assert.equal(onlyFiveDone.totalCourses, 18);
  assert.equal(onlyFiveDone.programPercent, 28);

  // Learning Hub credits all 18 and hits allComplete / 100%.
  const allEighteenHub = buildLearningHubCourseProgress({
    programSlug: NET_SEC_SLUG,
    courses: program.courses,
    courseProgress: program.courses.map((course) => ({
      programSlug: NET_SEC_SLUG,
      courseSlug: course.slug,
      courseId: course.courseraCourseId ?? null,
      status: 'COMPLETED' as const,
      percentComplete: 100,
      scoreScaled: null,
    })),
    courseraProgress: [],
  });
  assert.equal(allEighteenHub.completedSlugs.length, 18);

  const allEighteen = reconcileProgramProgress({
    validatedCourses: program.courses,
    localRows: program.courses.map((course) => ({
      courseSlug: course.slug,
      courseId: course.courseraCourseId ?? null,
      percentComplete: 100,
      status: 'COMPLETED' as const,
    })),
  });
  assert.equal(allEighteen.completedCount, 18);
  assert.equal(allEighteen.totalCourses, 18);
  assert.equal(allEighteen.programPercent, 100);
  assert.equal(allEighteen.allComplete, true);
});

test('Net+Sec+ has 18 of 18 unique Skill Missions attached to every live course', () => {
  const program = getProgramBySlug(NET_SEC_SLUG)!;
  const definitions = getSkillMissionDefinitionsForProgram(NET_SEC_SLUG);
  assert.equal(definitions.length, 18);

  const resolved = resolveSkillMissionsForCurriculum({
    programSlug: NET_SEC_SLUG,
    curriculumVersion: LEGACY_CURRICULUM_VERSION,
  });
  assert.equal(resolved.length, 18);

  const assignedSlugs = new Set(resolved.map((row) => row.assignedCourseSlug));
  assert.equal(assignedSlugs.size, 18, 'every Net+Sec+ course must have its own distinct mission');
  for (const course of program.courses) {
    assert.ok(assignedSlugs.has(course.slug), `missing Skill Mission for ${course.slug}`);
  }
  for (const mission of resolved) {
    assert.equal(
      mission.definition.quizQuestions.length,
      3,
      `${mission.definition.courseSlug} must have 3 quiz questions`,
    );
    assert.ok(
      mission.unlockCourseraCourseIds.length === 1,
      `${mission.definition.courseSlug} must carry its exact Coursera courseId`,
    );
  }
});

test('no active program introduces accidental un-unlockable Skill Mission orphans', () => {
  const unexpected: string[] = [];
  for (const program of PROGRAMS) {
    const courseSlugs = new Set(program.courses.map((course) => course.slug));
    const allowedOrphans = new Set(KNOWN_ORPHAN_MISSIONS.get(program.slug) ?? []);
    const resolved = resolveSkillMissionsForCurriculum({
      programSlug: program.slug,
      curriculumVersion: LEGACY_CURRICULUM_VERSION,
    });
    for (const mission of resolved) {
      if (!courseSlugs.has(mission.assignedCourseSlug) && !allowedOrphans.has(mission.definition.courseSlug)) {
        unexpected.push(
          `${program.slug} / ${mission.definition.courseSlug} ("${mission.definition.courseTitle}")`,
        );
      }
    }
  }
  assert.deepEqual(unexpected, [], `unexpected orphan Skill Missions:\n  ${unexpected.join('\n  ')}`);
});
