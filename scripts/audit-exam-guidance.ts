import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { PROGRAMS as listings } from '../marketing/src/data/programs';
import { buildDefaultLineItems } from '../lib/billing/packetDefaults';
import { getPackByProgram } from '../lib/content/checkpoints';
import { getCoursesForProgram } from '../lib/content/courseSkillMap';
import { getProgramEnrollmentSteps } from '../lib/content/programEnrollmentSteps';
import { PROGRAMS as portal } from '../lib/content/programs';
import { getSkillMissionDefinitionsForProgram } from '../lib/content/skillMissionCatalog';
import { checkExam, examReferences } from '../lib/credentials/examGuidance';

export function examInventory(date: string, language: string, code?: string) {
  const links = new Map<string, string[]>();
  function inspect(program: string, surface: string, label: string, material: unknown) {
    for (const key of examReferences(JSON.stringify(material))) {
      const references = links.get(key) ?? [];
      references.push([program, surface, label].join(' / '));
      links.set(key, references);
    }
  }

  for (const [surface, programs] of [['listing', listings], ['portal', portal]] as const) {
    for (const p of programs) {
      // Scan what learners can see, not the attached syllabus's source notes or old URL slugs.
      inspect(p.slug, surface, p.title, [p.title, p.description, p.skills]);
      for (const course of p.courses) {
        inspect(p.slug, surface, course.name, [course.name, course.description]);
      }
    }
  }
  for (const { slug } of portal) {
    for (const step of getProgramEnrollmentSteps(slug)) inspect(slug, 'enrollment', step.title, step);
    for (const mission of getSkillMissionDefinitionsForProgram(slug)) inspect(slug, 'practice', mission.courseTitle, mission);
    for (const map of getCoursesForProgram(slug)) inspect(slug, 'skills', map.courseName, map);
    for (const set of getPackByProgram(slug)?.courses ?? []) inspect(slug, 'checkpoint', set.courseName, set);
  }
  // Render the generic fee row with synthetic pricing. No tenant quote or voucher is retrieved.
  const voucher = buildDefaultLineItems({
    courses: [], programTitle: 'Training',
    pricing: { tuition: 0, certCost: 1, bookCost: 0, miscCost: 0, source: 'price_list_default' },
  });
  inspect('all', 'funding packet', 'default voucher wording', voucher);

  const keys = code ? [code] : [...links.keys()].sort();
  const results = keys.map((key) => {
    const check = checkExam(key, language, date);
    return { ...check, materials: links.get(check.code) ?? [] };
  });
  return { date, language, listings: listings.length, portal: portal.length, results };
}

function audit() {
  const { values: { date, language, code, json } } = parseArgs({ options: {
    date: { type: 'string' }, language: { type: 'string' }, code: { type: 'string' }, json: { type: 'boolean' },
  } });
  if (!date || !language || (code !== undefined && !code.trim())) {
    throw new Error('Usage: node --import tsx scripts/audit-exam-guidance.ts --date YYYY-MM-DD --language en [--code CS0-003] [--json]');
  }
  const scope = examInventory(date, language, code);
  const { results } = scope;
  if (json) {
    console.log(JSON.stringify(scope, null, 2));
  } else {
    console.log(date, language, '|', scope.listings, 'listings,', scope.portal, 'portal programs. Review only; no changes made.');
    for (const { code, status, reason, stopOn, exam, materials, reviewSource } of results) {
      console.log('\n' + code, status.toUpperCase(), '—', reason);
      if (stopOn) console.log('  Hold from:', stopOn);
      if (exam) console.log('  Verified', exam.verifiedOn, exam.sources.join(' '));
      if (reviewSource) console.log(' ', reviewSource);
      if (exam?.review) console.log(' ', exam.review);
      if (!materials.length) console.log('  No matching material in this scan.');
      for (const material of materials) console.log('  -', material);
    }
  }
  // A screened-out version warrants a stop even for an explicit lookup with no current WAP link.
  if (results.some(({ status }) => status === 'stop')) process.exitCode = 2;
  else if (code && results[0].status === 'review') process.exitCode = 3;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    audit();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Audit failed.');
    process.exitCode = 1;
  }
}
