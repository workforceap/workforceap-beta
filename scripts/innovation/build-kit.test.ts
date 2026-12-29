import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import JSZip from 'jszip';
import { buildKits } from './build-kit';
import { buildLab } from './build-lab';
import examples from './kit/examples.json';

const { JSDOM } = createRequire(__filename)('jsdom');

test('distributed editions are reproducible, linked internally and keep review examples staff-only', async () => {
  const kits = await buildKits();
  const second = await buildKits();
  for (const role of ['Learner', 'Staff'] as const) {
    assert.ok(kits[role].equals(second[role]));
    const archive = await JSZip.loadAsync(kits[role], { checkCRC32: true });
    const files = Object.keys(archive.files);
    if (role === 'Learner') {
      assert.deepEqual(files.sort(), ['Analyst practice.xlsx', 'Payment desk.html', 'Spreadsheet Detective.html', 'Start here.html']);
    } else {
      assert.ok(files.includes('Curriculum desk.html') && files.includes('Facilitator guide.html'));
      assert.equal(files.filter(f => f.endsWith('-feedback.json')).length, 3);
    }
    for (const name of files.filter(file => file.endsWith('.html'))) {
      const html = await archive.files[name].async('string');
      if (role === 'Learner' || name.endsWith('-work-sample.html')) {
        for (const entry of examples) {
          assert.ok(!html.includes(entry.review.feedback) && !html.includes(entry.memo), name);
        }
      }
      const doc: Document = new JSDOM(html).window.document;
      for (const link of doc.querySelectorAll('a[href]')) {
        const href = link.getAttribute('href')!;
        if (href.startsWith('https://') && name === 'Curriculum desk.html') continue;
        const [file, fragment] = href.split('#');
        if (file) assert.ok(files.includes(decodeURIComponent(file)), name + ' → ' + href);
        else assert.ok(doc.getElementById(fragment), name + ' → ' + href);
      }
    }
  }
});

test('same-device feedback: the right amount on a duplicate cannot become a sample until the learner repairs both rows', () => {
  // Only the trusted, local activity built from this checkout executes. No downloaded document is run.
  const dom = new JSDOM(buildLab('--fieldwork'), { runScripts: 'dangerously' });
  try {
    const doc: Document = dom.window.document;
    const input = (id: string, value: string) => {
      const control = doc.getElementById(id) as HTMLInputElement;
      control.value = value;
      control.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      control.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    };
    const click = (selector: string) => doc.querySelector<HTMLElement>(selector)!.click();
    const original = examples.find(example => example.caseId === 'independent')!;
    input('batch', 'independent');
    for (const choice of Object.values(original.first.choices)) {
      input('choice', choice!);
      click('#save');
    }
    input('amount', '907.00');
    click('#total button');
    input('memo', original.memo);
    click('#send');
    input('reply', original.reply);
    click('#send');
    click('#sameDevice');
    original.review.ratings.forEach((level, i) => click('input[name=r' + i + '][value="' + level + '"]'));
    input('feedback', original.review.feedback);
    click('#rating button[type=submit]');
    click('#sameLearner');
    input('revision', 'Release $907.00 and hold $711.60. Pay I05 once; hold I07. Purchasing will confirm I06 by 3 pm.');
    input('revisedAmount', '907');
    const submit = () => click('#rework button[type=submit]');
    const preview = () => doc.querySelector('iframe')!.getAttribute('srcdoc');
    submit();
    assert.equal(preview(), null);
    assert.match(doc.getElementById('repairStatus')!.textContent!, /I05, I07/);
    input('fix-I05', 'pay');
    submit();
    assert.equal(preview(), null);
    assert.match(doc.getElementById('repairStatus')!.textContent!, /Recheck I07/);
    input('fix-I07', 'duplicate');
    input('revisedAmount', '907.01');
    submit();
    assert.equal(preview(), null);
    input('revisedAmount', '907');
    submit();
    const sample = preview()!;
    assert.match(sample, /5 of 7/);
    assert.match(sample, /2 decisions changed/);
    assert.ok(!sample.includes(original.review.feedback) && !sample.includes(original.memo));
    click('#edit');
    input('fix-I07', 'pay');
    submit();
    assert.equal(preview(), null);
  } finally {
    dom.window.close();
  }
});
