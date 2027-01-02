import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import JSZip from 'jszip';
import { buildLab, checkOutputPath, labContext } from './build-lab';
import { buildCurriculumDesk } from './kit/curriculum';
import { buildWorkbook } from './kit/workbook';
import examples from './kit/examples.json';

type Files = Record<string, string | Buffer>;
const read = (name: string) => readFileSync(join(__dirname, name), 'utf8').replaceAll('\r\n', '\n');
const page = (name: string) => read('kit/' + name).replace('/* guide */', () => read('kit/guide.css'));

// These are bundled, trusted pilot scripts and invented examples only. Never scan a downloads folder.
function samples(): Files {
  const scripts = ['cases', 'evidence', 'repair', 'portfolio'].map(name => read('fieldwork/' + name + '.js'));
  const { Evidence, portfolioHTML } = runInNewContext(scripts.join('\n') + '\n({ Evidence, portfolioHTML })');
  const files: Files = {};
  for (const packet of examples) {
    const checked = Evidence.check(packet);
    files[checked.caseId + '-feedback.json'] = JSON.stringify(checked, null, 2);
    if (packet.caseId !== 'independent') continue;
    files['independent-review.json'] = JSON.stringify({ ...checked, review: null }, null, 2);
    const revision = 'Release $907.00 and hold $711.60. Pay I05, the first Greenbox Safety invoice, and hold its $268.00 duplicate I07. I06 bills 11 units against 10 approved. Purchasing must confirm an amended order before I report to finance at 3 p.m.';
    const corrected = { choices: { ...packet.first.choices, I05: 'pay', I07: 'duplicate' }, payable: 90700 };
    files['independent-work-sample.html'] = portfolioHTML({ ...checked, revision }, corrected);
  }
  const { reviewSheet, rows } = runInNewContext(
    [read('reports.js'), read('review-sheet.js'),
      '({ reviewSheet, rows: [reportRows(scenarios[0], false), reportRows(scenarios[0], true)] })'].join('\n'),
  );
  files['Sample-review.html'] = reviewSheet({
    ...labContext(), outsideHelp: false,
    attempts: [
      { kind: 'Practice', scenario: 'Purchase report', rows: rows[0], hints: 2, tries: 2, chosen: '1043', entered: 10000, correct: true },
      { kind: 'Independent check', scenario: 'Purchase report', rows: rows[1], hints: 0, tries: 1, chosen: '2072', entered: 11200, correct: true },
    ],
    note: 'Hold order 2072. Seven at $16 is $112, or $20 less than reported. I will check the invoice with purchasing before noon.',
  });
  return files;
}

async function zip(files: Files) {
  const archive = new JSZip();
  for (const [name, bytes] of Object.entries(files)) {
    archive.file(name, bytes, { date: new Date(Date.UTC(2000, 0, 1)) });
  }
  return archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 8 } });
}

export async function buildKits() {
  // Separate allowlists: neither private review examples nor facilitator keys belong in the learner ZIP.
  const learner: Files = {
    'Start here.html': page('start.html'),
    'Spreadsheet Detective.html': buildLab(),
    'Payment desk.html': buildLab('--fieldwork'),
    'Analyst practice.xlsx': await buildWorkbook(),
  };
  const staff: Files = {
    'Staff start.html': page('staff.html'),
    ...learner,
    'Compare attempts.html': buildLab('--compare'),
    'Curriculum desk.html': buildCurriculumDesk(),
    'Facilitator guide.html': page('facilitator.html'),
    'Pilot worksheet.html': page('worksheet.html'),
    ...samples(),
  };
  return { Learner: await zip(learner), Staff: await zip(staff) };
}

async function main() {
  if (process.argv.length !== 3 || !process.argv[2]?.trim()) {
    throw new Error('Pass a new output directory outside the checkout.');
  }
  const output = resolve(process.argv[2]);
  checkOutputPath(output);
  const kits = await buildKits();
  mkdirSync(output); // Refuse existing directories, even empty ones.
  for (const [role, bytes] of Object.entries(kits)) {
    const path = join(output, 'WorkforceAP-Analyst-' + role + '.zip');
    writeFileSync(path, bytes, { flag: 'wx' });
    console.log(path);
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'Could not build kits.');
    process.exitCode = 1;
  });
}
