import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { getProgramCurriculumManifest } from '../../../lib/content/programCurriculumManifest';
import { REVISED_PROGRAM_OCCUPATION_ALIGNMENT } from '../../../lib/content/programOccupationAlignment';
import { curriculumWatch } from '../../../lib/coursera/curriculumWatch';
import demo from '../../../lib/coursera/curriculumWatch/demo.json';
import { getProgramSyllabus } from '../../../shared/programSyllabi';
import { examInventory } from '../../audit-exam-guidance';

const read = (file: string) => readFileSync(join(__dirname, file), 'utf8').replace(/\r\n/g, '\n');
const alignment = REVISED_PROGRAM_OCCUPATION_ALIGNMENT.managementAnalyst;

function courseImpact() {
  const watch = curriculumWatch(demo);
  const { pin } = watch.unresolvedPins.find(row => row.pin.lessonIds.includes('payment-desk')) ?? {};
  const change = watch.reviews.find(row => row.kind === 'modified' && row.courseId === pin?.courseraCourseId);
  const before = change?.before?.modules.find(m => m.id === pin?.moduleId);
  const after = change?.after?.modules.find(m => m.id === pin?.moduleId);
  const course = getProgramCurriculumManifest(alignment.programSlug)?.courses.find(c => c.slug === pin?.canonicalCourseSlug);
  if (watch.resume || !pin || pin.canonicalProgramSlug !== alignment.programSlug || !course || !before || !after) {
    throw new Error('Review the synthetic module change and its pilot mapping before rebuilding the desk.');
  }
  const count = (kind: 'added' | 'modified' | 'removed') => watch.reviews.filter(row => row.kind === kind).length;
  return {
    added: count('added'), modified: count('modified'), removed: count('removed'),
    title: course.name, before: before.revision, after: after.revision, available: change?.after?.available,
    version: pin.curriculumVersion, lessons: pin.lessonIds, skills: pin.competencyIds,
  };
}

function snapshot() {
  // This is the date of the documented public review, never the build machine's clock.
  const { results, ...scope } = examInventory('2026-12-28', 'en');
  const program = 'it-support-professional-certificate-ibm';
  const conflict = getProgramSyllabus(program)?.courses.findIndex(c => c.name.includes('Tech+') && c.description.includes('ITF+'));
  return {
    ...scope, program, courseNumber: conflict !== undefined && conflict >= 0 ? conflict + 1 : null,
    references: results.map(({ code, materials }) => ({ code, materials })),
    impact: courseImpact(), occupation: alignment.operational.primaryOnetSocCode,
  };
}

export function buildCurriculumDesk(): string {
  // Compile the trusted, dependency-free registry and its rules into the same closure as the UI.
  const registry = ts.transpileModule(read('../../../lib/credentials/examGuidance.ts'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, newLine: ts.NewLineKind.LineFeed },
  }).outputText;
  const code = [
    "(() => { 'use strict';", 'const exports = {};', registry,
    'const desk = ' + JSON.stringify(snapshot()).replaceAll('<', '\\u003c') + ';',
    read('curriculum.js'), '})();',
  ].join('\n');
  const styles = read('guide.css');
  if (/@import\s|url\(|<\/style/i.test(styles) || /<\/script|\brequire\s*\(/i.test(code)) {
    throw new Error('Curriculum desk requires self-contained inline assets.');
  }
  return read('curriculum.html').replace('/* guide */', () => styles).replace('/* desk */', () => code);
}
