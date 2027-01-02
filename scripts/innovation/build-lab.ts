import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { REVISED_PROGRAM_OCCUPATION_ALIGNMENT } from '../../lib/content/programOccupationAlignment';
import { getProgramCurriculumManifest } from '../../lib/content/programCurriculumManifest';
import pages from '../../lib/coursera/curriculumWatch/demo.json';

const read = (file: string) => readFileSync(join(__dirname, file), 'utf8');
const alignment = REVISED_PROGRAM_OCCUPATION_ALIGNMENT.managementAnalyst;

type LabMode = '--fieldwork' | '--compare' | undefined;
export function labContext(mode?: LabMode) {
  const lesson = mode ? 'payment-desk' : 'spreadsheet-detective';
  const pin = pages.flatMap(page => page.pins ?? []).find(p => p.lessonIds.includes(lesson));
  const course = getProgramCurriculumManifest(alignment.programSlug)?.courses.find(c => c.slug === pin?.canonicalCourseSlug);
  if (!pin || pin.canonicalProgramSlug !== alignment.programSlug || !course) {
    throw new Error('Review the pilot mapping before building ' + lesson + '.');
  }
  return {
    version: mode ? 'Fieldwork v1' : 'Practice v1',
    course: course.name,
    occupation: 'Management Analysts · ' + alignment.operational.primaryOnetSocCode,
  };
}

export function buildLab(mode?: LabMode) {
  const context = labContext(mode);
  const compare = mode === '--compare';
  const template = compare ? 'fieldwork/compare' : mode ? 'fieldwork/desk' : 'lab';
  const scripts = mode
    ? ['fieldwork/cases.js', 'fieldwork/evidence.js',
      ...(compare ? ['fieldwork/comparison.js'] : ['fieldwork/repair.js', 'fieldwork/portfolio.js']), template + '.js']
    : ['reports.js', 'review-sheet.js', 'lab.js'];
  const css = read('../../css/portal-tokens.css').replace("@import './wa-brand-tokens.css';",
    () => read('../../css/wa-brand-tokens.css')) + '\n' + (compare ? read('fieldwork/desk.css') + '\n' : '') + read(template + '.css');
  const code = [
    "'use strict';",
    'const pathway = ' + JSON.stringify(context).replaceAll('<', '\\u003c') + ';',
    ...scripts.map(read),
  ].join('\n');
  if (/@import\s|url\(/i.test(css) || /<\/script/i.test(code)) throw new Error('Offline bundle contains an invalid asset.');
  return read(template + '.html').replace('/* styles */', () => css).replace('/* pilot */', () => code);
}

export function checkOutputPath(output: string) {
  const destination = relative(realpathSync(join(__dirname, '../..')), realpathSync(dirname(output)));
  if (!isAbsolute(destination) && destination.split(/[\\/]/)[0] !== '..') {
    throw new Error('Keep the local pilot outside the repository.');
  }
}

if (require.main === module) {
  const mode = process.argv[3];
  if (process.argv.length > 4 || (mode !== undefined && mode !== '--fieldwork' && mode !== '--compare')) {
    throw new Error('Expected an output path and optional --fieldwork or --compare.');
  }
  const output = process.argv[2];
  if (!output || !output.endsWith('.html')) throw new Error('Pass a new local .html output path outside the live site.');
  checkOutputPath(output);
  writeFileSync(output, buildLab(mode), { flag: 'wx' });
  console.log(output);
}
