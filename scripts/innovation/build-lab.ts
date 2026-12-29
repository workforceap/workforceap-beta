import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { REVISED_PROGRAM_OCCUPATION_ALIGNMENT } from '../../lib/content/programOccupationAlignment';
import { getProgramCurriculumManifest } from '../../lib/content/programCurriculumManifest';
import pages from '../../lib/coursera/curriculumWatch/demo.json';

const read = (file: string) => readFileSync(join(__dirname, file), 'utf8');
const alignment = REVISED_PROGRAM_OCCUPATION_ALIGNMENT.managementAnalyst;
const pin = pages.flatMap(page => page.pins ?? []).find(p => p.lessonIds.includes('spreadsheet-detective'));
const course = getProgramCurriculumManifest(alignment.programSlug)?.courses.find(c => c.slug === pin?.canonicalCourseSlug);
if (!pin || pin.canonicalProgramSlug !== alignment.programSlug || !course) {
  throw new Error('Review the pilot mapping before building Spreadsheet Detective.');
}

const context = {
  version: 'Practice v1',
  course: course.name,
  occupation: 'Management Analysts · ' + alignment.operational.primaryOnetSocCode,
};
const css = read('../../css/portal-tokens.css').replace("@import './wa-brand-tokens.css';",
  () => read('../../css/wa-brand-tokens.css')) + '\n' + read('lab.css');
const code = [
  "'use strict';",
  'const pathway = ' + JSON.stringify(context).replaceAll('<', '\\u003c') + ';',
  read('reports.js'), read('review-sheet.js'), read('lab.js'),
].join('\n');
if (/@import\s|url\(/i.test(css) || /<\/script/i.test(code)) throw new Error('Offline bundle contains an invalid asset.');
const html = read('lab.html').replace('/* styles */', () => css).replace('/* pilot */', () => code);
const output = process.argv[2];
if (!output || !output.endsWith('.html')) throw new Error('Pass a new local .html output path outside the live site.');
const destination = relative(realpathSync(join(__dirname, '../..')), realpathSync(dirname(output)));
if (!isAbsolute(destination) && destination.split(/[\\/]/)[0] !== '..') {
  throw new Error('Keep the local pilot outside the repository.');
}
writeFileSync(output, html, { flag: 'wx' });
console.log(output);
