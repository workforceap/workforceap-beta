import assert from 'node:assert/strict';
import test from 'node:test';

import { CURATED_COLLECTIONS } from '@/lib/content/coursera/curatedCollections';
import { COURSERA_LEARNING_PATHS } from '@/lib/content/coursera/learningPaths';
import { DISCOVERED_COURSERA_PROGRAMS } from '@/lib/content/courseraDiscoveredCatalog';
import { isWorkforceApCourse } from '@/lib/content/courseDelivery';
import { normalizeCourseraCourseId } from '@/lib/content/programCurriculumManifest';
import { activeCurriculumVersion, getProgramCoursesForCurriculumVersion } from '@/lib/member/curriculumAssignment';
import { resolveSkillMissionsForCurriculum } from '@/lib/member/skillMissionCurriculum';
import { PROGRAMS } from '@/lib/content/programs';
import { isWorkforceApLabRow } from '@/lib/coursera/progressTileSummary';
import { reconcileProgramProgress } from '@/lib/coursera/progressReconciliation';

/**
 * Pure behavioral parity guard across ALL 20 WorkforceAP programs.
 *
 * Zero readFileSync: exercises real catalog, Coursera Learning Path,
 * discovered catalog, delivery boundary, and progress reconciliation exports.
 */

const PMP = 'project-management-professional-certificate-microsoft';
const MIGRATION_PAUSED_PROGRAMS = new Set([
  PMP,
  'data-analytics-professional-certificate-google',
  'data-science-professional-certificate-ibm',
  'ux-design-professional-certificate-google',
]);

const WORKFORCEAP_IN_PLATFORM_PROGRAMS = new Set([
  'digital-literacy-empowerment-class',
  'certified-production-technician-cpt',
  'certified-logistics-technician-clt',
  'core-construction-training-certificate',
]);

test('catalog covers all 20 programs with zero duplicate slugs and exact migration-pause set', () => {
  assert.equal(PROGRAMS.length, 20);
  assert.equal(new Set(PROGRAMS.map((p) => p.slug)).size, 20);

  const paused = PROGRAMS
    .filter((p) => p.curriculumMigrationPending === true)
    .map((p) => p.slug)
    .sort();
  assert.deepEqual(paused, [...MIGRATION_PAUSED_PROGRAMS].sort());
});

test('active programs and the frozen PMP track bind every curated collection course and credit 100% completion', () => {
  const activeCourseraPrograms = PROGRAMS.filter((p) => {
    // Continue testing all ten existing PMP credit bindings even while
    // new assignments are paused for the eleven-course replacement.
    if (MIGRATION_PAUSED_PROGRAMS.has(p.slug) && p.slug !== PMP) return false;
    return COURSERA_LEARNING_PATHS.some((lp) => lp.programSlug === p.slug);
  });
  assert.equal(activeCourseraPrograms.length, 13);

  for (const program of activeCourseraPrograms) {
    const lp = COURSERA_LEARNING_PATHS.find((entry) => entry.programSlug === program.slug);
    assert.ok(lp, `${program.slug}: missing COURSERA_LEARNING_PATHS entry`);

    const curated = CURATED_COLLECTIONS.find((c) => c.collectionId === lp.collectionId);
    assert.ok(curated, `${program.slug}: missing CURATED_COLLECTIONS entry for ${lp.collectionId}`);

    const discovered = DISCOVERED_COURSERA_PROGRAMS[program.slug];
    assert.ok(discovered, `${program.slug}: missing DISCOVERED_COURSERA_PROGRAMS entry`);

    const discoveredIds = new Set(
      discovered.courses
        .map((course) => normalizeCourseraCourseId(course.courseId))
        .filter((id): id is string => Boolean(id)),
    );
    const programIds = new Set(
      program.courses
        .map((course) => normalizeCourseraCourseId(course.courseraCourseId))
        .filter((id): id is string => Boolean(id)),
    );

    for (const curatedCourse of curated.courses) {
      const nid = normalizeCourseraCourseId(curatedCourse.courseId);
      assert.ok(nid, `${program.slug}: curated course missing courseId`);
      assert.ok(
        discoveredIds.has(nid),
        `${program.slug}: curated course ${nid} (${curatedCourse.slug}) missing from courseraDiscoveredCatalog`,
      );
      assert.ok(
        programIds.has(nid),
        `${program.slug}: curated course ${nid} (${curatedCourse.slug}) missing from PROGRAMS operational courses`,
      );
    }

    // No stale extra Coursera course IDs (e.g., dropped Make the Sale) should remain bound.
    const curatedIds = new Set(
      curated.courses
        .map((course) => normalizeCourseraCourseId(course.courseId))
        .filter((id): id is string => Boolean(id)),
    );
    const extraInProgram = [...programIds].filter((id) => !curatedIds.has(id));
    assert.deepEqual(
      extraInProgram,
      [],
      `${program.slug}: operational program binds Coursera IDs absent from ${lp.collectionId}`,
    );

    // Every curated Coursera course must be credited by reconcileProgramProgress.
    const courseraOnlyRows = curated.courses.map((course) => ({
      courseSlug: course.slug,
      courseId: course.courseId,
      percentComplete: 100,
      status: 'COMPLETED' as const,
    }));
    const courseraReconciled = reconcileProgramProgress({
      validatedCourses: program.courses,
      localRows: courseraOnlyRows,
    });
    assert.equal(
      courseraReconciled.completedCount,
      curated.courses.length,
      `${program.slug}: expected all ${curated.courses.length} curated Coursera courses to credit`,
    );

    // Completing all operational rows (Coursera + any WorkforceAP Lab row) reaches 100% and allComplete.
    const labRows = program.courses.filter(isWorkforceApLabRow);
    const allRows = [
      ...courseraOnlyRows,
      ...labRows.map((lab) => ({
        courseSlug: lab.slug,
        courseId: null,
        percentComplete: 100,
        status: 'COMPLETED' as const,
      })),
    ];
    const fullReconciled = reconcileProgramProgress({
      validatedCourses: program.courses,
      localRows: allRows,
    });
    assert.equal(fullReconciled.totalCourses, program.courses.length);
    assert.equal(fullReconciled.completedCount, program.courses.length);
    assert.equal(fullReconciled.programPercent, 100);
    assert.equal(fullReconciled.allComplete, true);

    // Planned hours must match the TWC syllabus total whenever one exists.
    if (program.syllabus) {
      const plannedHours = program.courses.reduce((sum, course) => sum + course.estimatedHours, 0);
      assert.equal(
        plannedHours,
        program.syllabus.totalHours,
        `${program.slug}: planned hours ${plannedHours} != TWC syllabus ${program.syllabus.totalHours}`,
      );
    }
  }
});

// Curated legacy-v1 IDs absent from lp_mapping.json (check-coursera-catalog-placeholders.mjs
// forbids hand-writing ids into courseraDiscoveredCatalog.ts without B4B/lp_mapping backing).
const KNOWN_FROZEN_UNMAPPED_CURATED_IDS = new Set([
  'zQV3KCOCEeui6AoQjSZBrQ', // data-science: Introduction to Data Engineering (pWA8u)
  'XXZBGc97EeufchLeGgZGZQ', // data-science: Relational Database Administration (DBA) (pWA8u)
  'V2tYXNFWEe-3_Q7tYtYdfw', // data-science: Relational Database Administration Capstone Project (pWA8u)
  '1psdSVOIEeyc0w4h2jEFEQ', // data-analytics: Introduction to Management Consulting (Qa9KU)
  'zPU_kmRfEe-e0g4kKcdYJQ', // data-analytics: Introduction to Business Analysis (Qa9KU)
  '2Bmux6DTEe-3hg4qgegfwQ', // data-analytics: ECBA Preparation Exam (Qa9KU)
]);

test('migration-paused programs stay frozen for v2 and match lp_mapping-backed discovered IDs', () => {
  for (const slug of MIGRATION_PAUSED_PROGRAMS) {
    const program = PROGRAMS.find((p) => p.slug === slug);
    assert.ok(program, `${slug}: missing program`);
    assert.equal(program.curriculumMigrationPending, true, `${slug}: must stay paused for v2 migration`);

    const lp = COURSERA_LEARNING_PATHS.find((entry) => entry.programSlug === slug);
    assert.ok(lp, `${slug}: missing learning path`);
    const curated = CURATED_COLLECTIONS.find((c) => c.collectionId === lp.collectionId);
    assert.ok(curated, `${slug}: missing curated collection ${lp.collectionId}`);
    const discovered = DISCOVERED_COURSERA_PROGRAMS[slug];
    assert.ok(discovered, `${slug}: missing discovered catalog`);

    const discoveredIds = new Set(
      discovered.courses
        .map((course) => normalizeCourseraCourseId(course.courseId))
        .filter((id): id is string => Boolean(id)),
    );
    for (const curatedCourse of curated.courses) {
      const nid = normalizeCourseraCourseId(curatedCourse.courseId);
      assert.ok(nid, `${slug}: blank curated ID`);
      if (KNOWN_FROZEN_UNMAPPED_CURATED_IDS.has(nid)) continue;
      assert.ok(
        discoveredIds.has(nid),
        `${slug}: curated ID ${curatedCourse.courseId} missing from courseraDiscoveredCatalog`,
      );
    }

    // Legacy operational hours still match the regulated syllabus total.
    assert.ok(program.syllabus);
    assert.equal(
      program.courses.reduce((sum, course) => sum + course.estimatedHours, 0),
      program.syllabus.totalHours,
    );
  }
});

test('non-Coursera WorkforceAP programs explicitly mark all courses kind: workforceap', () => {
  for (const slug of WORKFORCEAP_IN_PLATFORM_PROGRAMS) {
    const program = PROGRAMS.find((p) => p.slug === slug);
    assert.ok(program, `${slug}: missing program`);
    assert.ok(program.courses.length > 0, `${slug}: must define courses`);
    for (const course of program.courses) {
      assert.equal(
        isWorkforceApCourse(course),
        true,
        `${slug} / ${course.slug}: expected kind: 'workforceap'`,
      );
      assert.equal(course.courseraCourseId, undefined, `${slug} / ${course.slug}: must not carry Coursera ID`);
    }
  }
});

test('PMP preserves legacy completion, Skill Missions, and #1-#3 transition without positional credit transfer', () => {
  const program = PROGRAMS.find((p) => p.slug === PMP)!;
  assert.equal(activeCurriculumVersion(PMP), 'legacy-v1');
  const original = getProgramCoursesForCurriculumVersion(program, 'legacy-v1');
  assert.deepEqual(getProgramCoursesForCurriculumVersion(program, null), original);
  assert.equal(original.length, 10);

  const revised = program.syllabus!.courses.map((course) => ({
    name: course.name,
    slug: course.courseraSlug!,
    estimatedHours: course.hours,
    courseraCourseId: course.courseraCourseId,
  }));
  assert.equal(revised.length, 11);
  assert.equal(revised.reduce((sum, c) => sum + c.estimatedHours, 0), 160);
  // Courses #1-#3 share identical slugs and provider IDs so a learner who
  // completed #1-#3 keeps full credit when transitioned to the 11-course track.
  assert.deepEqual(original.slice(0, 3).map((c) => c.slug), revised.slice(0, 3).map((c) => c.slug));
  assert.deepEqual(
    original.slice(0, 3).map((c) => c.courseraCourseId),
    revised.slice(0, 3).map((c) => c.courseraCourseId),
  );

  const credits = original.map((c) => ({
    courseSlug: c.slug,
    courseId: c.courseraCourseId,
    status: 'COMPLETED' as const,
    percentComplete: 100,
  }));
  const afterThree = (validatedCourses: typeof revised | typeof original) =>
    reconcileProgramProgress({ validatedCourses, localRows: credits.slice(0, 3) });
  const legacy = afterThree(original);
  const proposed = afterThree(revised);
  assert.deepEqual([legacy.completedCount, legacy.totalCourses], [3, 10]);
  assert.deepEqual([proposed.completedCount, proposed.totalCourses], [3, 11]);
  assert.equal(legacy.rows.find((c) => !c.displayCompleted)?.courseSlug, 'process-groups-and-processes-in-project-management');
  assert.equal(proposed.rows.find((c) => !c.displayCompleted)?.courseSlug, 'project-management-principles');

  // Legacy 10/10 graduates stay complete on legacy-v1, and retired PM4R courses
  // never grant positional credit for the 3 new courses on the revised track.
  assert.equal(reconcileProgramProgress({ validatedCourses: original, localRows: credits }).allComplete, true);
  const overlap = reconcileProgramProgress({ validatedCourses: revised, localRows: credits });
  assert.equal(overlap.completedCount, 8);
  assert.deepEqual(overlap.rows.filter((r) => !r.displayCompleted).map((r) => r.courseSlug), [
    'agile-and-hybrid-approaches-in-a-project-environment',
    'high-performing-pmos',
    'managing-projects-with-ai',
  ]);

  // Skill Missions parity: legacy-v1 resolves all 10 missions to the 10 frozen operational courses.
  const legacyMissions = resolveSkillMissionsForCurriculum({
    programSlug: PMP,
    curriculumVersion: 'legacy-v1',
  });
  assert.equal(legacyMissions.length, 10);
  const originalSlugs = new Set(original.map((c) => c.slug));
  for (const mission of legacyMissions) {
    assert.ok(
      originalSlugs.has(mission.assignedCourseSlug),
      `PMP legacy mission ${mission.definition.courseSlug} assigned to unknown slug ${mission.assignedCourseSlug}`,
    );
  }
});
