import test from 'node:test';
import assert from 'node:assert/strict';
import { PROGRAMS as APP_PROGRAMS } from './programs';
import { PROGRAMS as MARKETING_PROGRAMS } from '../../marketing/src/data/programs';
import { getProgramSyllabus } from '../../shared/programSyllabi';
import { CURATED_COLLECTIONS } from './coursera/curatedCollections';
import { normalizeCourseraCourseId } from './programCurriculumManifest';
import { programFundingRequiresConfirmation, publicProgramFundingCopy, publicProgramFundingLabel } from '../../marketing/src/data/programFunding';

/**
 * Locks marketing/src/data/programs.ts (the public site — and the source
 * for marketing/src/pages/programs/price-list.astro, the document shared
 * with TWC / workforce boards) against silently drifting from
 * lib/content/programs.ts (the app catalog used for enrollment and the
 * member dashboard).
 *
 * Both catalogs must expose the same slugs, titles, duration labels and
 * estimated-hour totals. Active course lists must also agree. The two amended
 * programs below retain frozen operational keys for existing learner progress;
 * their public course lists must instead match the supplied approved syllabus,
 * and new assignments must remain paused. This source comparison does not
 * certify current provider availability, licenses, or owner policy approval.
 */

function sumHours(courses: { estimatedHours: number }[]): number {
  return courses.reduce((sum, c) => sum + (c.estimatedHours ?? 0), 0);
}

const appBySlug = new Map(APP_PROGRAMS.map((p) => [p.slug, p]));
const marketingBySlug = new Map(MARKETING_PROGRAMS.map((p) => [p.slug, p]));
const sharedSlugs = [...marketingBySlug.keys()];
const FROZEN_OPERATIONAL_PROGRAMS = new Set([
  'data-analytics-professional-certificate-google',
  'data-science-professional-certificate-ibm',
]);
// Marketing stays strictly locked to the signed TWC PDFs (160h each); the app
// portal runs the live Coursera Learning Path collections (plus Mike's
// 2026-09-20 WorkforceAP Lab row where the syllabus carries one), scaled to the
// same 160h total so progress, launches, and Skill Missions match Coursera.
//
// Project Management (December 26, 2026 owner revision): marketing shows the
// revised 11-course syllabus; the app keeps the 10 courses of collection 1cvGr
// as last downloaded, so existing learner progress and completion counts do
// not move until the three new course ids and a fresh download are committed.
const LIVE_COURSERA_COLLECTION_OVERRIDES = new Map([
  ['cybersecurity-professional-certificate-google', '81uci'],
  ['comptia-a-professional-certificate', 'JpPZG'],
  ['digital-marketing-e-commerce-google', 'pzskj'],
  ['project-management-professional-certificate-microsoft', '1cvGr'],
]);

test('October catalog funding exclusions change public claims without changing enrollment policy', () => {
  for (const slug of ['certified-production-technician-cpt', 'certified-logistics-technician-clt']) {
    const program = marketingBySlug.get(slug)!;
    assert.equal(publicProgramFundingLabel(program), 'Funding confirmation required');
    assert.equal(publicProgramFundingCopy(program), 'Program details, costs and available funding are still being confirmed. Ask an advisor about this program before starting an application.');
    assert.equal(program.fundingSource, 'WIOA');
    assert.equal(appBySlug.get(slug)!.fundingSource, 'WIOA');
  }
  for (const slug of ['digital-literacy-empowerment-class', 'it-support-professional-certificate-ibm', 'core-construction-training-certificate']) {
    const program = marketingBySlug.get(slug)!;
    assert.equal(publicProgramFundingLabel(program), program.fundingSource === 'WIOA' ? 'WIOA/Grant if eligible' : program.fundingSource);
  }
});

test('public funding copy never guarantees WIOA approval for any listed program', () => {
  for (const program of MARKETING_PROGRAMS) {
    const copy = publicProgramFundingCopy(program);
    assert.doesNotMatch(copy, /^Available at no cost through/);
    if (programFundingRequiresConfirmation(program)) {
      assert.equal(copy, 'Program details, costs and available funding are still being confirmed. Ask an advisor about this program before starting an application.');
      assert.doesNotMatch(copy, /never billed|no cost|Apply Now/i);
    } else if (program.fundingSource === 'WIOA') {
      assert.match(copy, /local workforce board/);
      assert.match(copy, /if you qualify/);
      assert.doesNotMatch(copy, /will cover|guaranteed/i);
    } else if (program.fundingSource === 'Grant') {
      assert.doesNotMatch(copy, /workforce board/i);
      assert.match(copy, /eligibility requirements/);
    }
  }
  assert.equal(MARKETING_PROGRAMS.length, APP_PROGRAMS.length);
});

test('marketing and app program catalogs expose the same program slugs', () => {
  assert.deepEqual([...marketingBySlug.keys()].sort(), [...appBySlug.keys()].sort());
});

for (const slug of sharedSlugs) {
  const appProgram = appBySlug.get(slug)!;
  const marketingProgram = marketingBySlug.get(slug)!;

  test(`program catalog parity — title: ${slug}`, () => {
    assert.equal(marketingProgram.title, appProgram.title, `title mismatch for ${slug}`);
  });

  test(`program catalog parity — duration: ${slug}`, () => {
    assert.equal(marketingProgram.duration, appProgram.duration);
  });

  test(`program catalog parity — estimated course hours: ${slug}`, () => {
    const appHours = sumHours(appProgram.courses);
    const marketingHours = sumHours(marketingProgram.courses);
    assert.equal(
      marketingHours,
      appHours,
      `estimated-hour total mismatch for ${slug}: marketing=${marketingHours} app=${appHours}`
    );
  });

  test(`program catalog parity — course list: ${slug}`, () => {
    const projectCourses = (program: typeof appProgram | typeof marketingProgram) =>
      program.courses.map(({ name, estimatedHours }) => ({ name, estimatedHours }));
    if (FROZEN_OPERATIONAL_PROGRAMS.has(slug)) {
      assert.equal(appProgram.curriculumMigrationPending, true);
      const syllabus = getProgramSyllabus(slug);
      assert.ok(syllabus, `expected an approved syllabus for ${slug}`);
      assert.deepEqual(projectCourses(marketingProgram), syllabus.courses.map(({ name, hours }) => ({
        name, estimatedHours: hours,
      })));
      return;
    }
    const collectionId = LIVE_COURSERA_COLLECTION_OVERRIDES.get(slug);
    if (collectionId) {
      const syllabus = getProgramSyllabus(slug);
      assert.ok(syllabus, `expected an approved syllabus for ${slug}`);
      assert.deepEqual(projectCourses(marketingProgram), syllabus.courses.map(({ name, hours }) => ({
        name, estimatedHours: hours,
      })));
      const collection = CURATED_COLLECTIONS.find((row) => row.collectionId === collectionId);
      assert.ok(collection, `expected curated collection ${collectionId} for ${slug}`);
      const appCourseraIds = appProgram.courses
        .map((course) => normalizeCourseraCourseId(course.courseraCourseId))
        .filter((id): id is string => Boolean(id));
      const curatedIds = collection.courses.map((course) => normalizeCourseraCourseId(course.courseId));
      if (slug === 'cybersecurity-professional-certificate-google') {
        assert.deepEqual(appCourseraIds, curatedIds);
      } else {
        // CompTIA A+ keeps COURSE_SLUG_REMAP positions #5/#9 and both A+/DM keep
        // their unbound WorkforceAP Lab row, so compare the live Coursera ID set.
        assert.deepEqual([...appCourseraIds].sort(), [...curatedIds].sort());
      }
      return;
    }
    assert.deepEqual(projectCourses(marketingProgram), projectCourses(appProgram));
  });
}
