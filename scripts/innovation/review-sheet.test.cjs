const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { JSDOM } = require('jsdom');

const source = readFileSync(join(__dirname, 'review-sheet.js'), 'utf8');
const reviewSheet = runInNewContext(source + '\nreviewSheet');
const report = {
  course: 'Excel and Cognos', occupation: 'Management Analysts', version: 'Pilot 1',
  note: 'We need to see the invoice.', outsideHelp: false,
  attempts: [
    { kind: 'Practice', scenario: 'Orders', rows: [{ id: 'A', qty: 3, cents: 111, shown: 343 }],
      chosen: 'A', entered: 333, correct: true, hints: 2, tries: 3 },
    { kind: 'Independent check', scenario: 'Shipments', rows: [
      { id: 'B', qty: 4, cents: 25, shown: 100 }, { id: 'C', qty: 7, cents: 17, shown: 118 },
    ], chosen: 'B', entered: 101, correct: false, hints: 0, tries: 1 },
  ],
};

test('preserves an incorrect first check alongside assisted practice and shows the actual discrepancy', () => {
  const doc = new JSDOM(reviewSheet(report)).window.document;
  const [practice, check] = doc.querySelectorAll('section');
  assert.match(practice.textContent, /Assisted · 2 hints\s+· 3 tries/);
  assert.match(practice.textContent, /Entered \$3.33 for A/);
  assert.match(practice.textContent, /\+\$0.10/);
  assert.match(check.textContent, /No help reported\s+· First answer/);
  assert.match(check.textContent, /Entered \$1.01 for B · Correction needs revision/);
  const rows = Array.from(check.querySelectorAll('tbody tr'), row => Array.from(row.cells, cell => cell.textContent));
  assert.deepEqual(rows, [
    ['B (selected)', '4', '$0.25', '$1.00', '$1.00', '$0.00'],
    ['C', '7', '$0.17', '$1.18', '$1.19', '−$0.01'],
  ]);
});

test('notes are inert, outside help stays with the check and prompts are editable and labelled', () => {
  const attack = '<img src="https://example.invalid"><script>1</script> & "quoted"';
  const doc = new JSDOM(reviewSheet({ ...report, outsideHelp: true, note: attack,
    attempts: [{ ...report.attempts[0], hints: 0, scenario: attack }, report.attempts[1]] })).window.document;
  assert.equal(doc.querySelector('.message').textContent, attack);
  assert.equal(doc.querySelector('img,script,[src],[href],form'), null);
  assert.match(doc.querySelector('meta[http-equiv]').content, /default-src 'none'/);
  const [practice, check] = doc.querySelectorAll('section');
  assert.match(practice.textContent, /No hints used/);
  assert.doesNotMatch(practice.textContent, /Outside help/);
  assert.match(check.textContent, /Assisted · Outside help reported/);
  const boxes = doc.querySelectorAll('[role="textbox"][contenteditable="plaintext-only"]');
  assert.equal(boxes.length, 3);
  for (const box of boxes) assert.ok(doc.getElementById(box.getAttribute('aria-labelledby')).textContent);
});
