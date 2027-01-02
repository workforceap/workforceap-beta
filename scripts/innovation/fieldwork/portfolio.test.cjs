const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');
const { JSDOM } = require('jsdom');

const scripts = ['cases.js', 'evidence.js', 'repair.js', 'portfolio.js'].map(name => readFileSync(join(__dirname, name), 'utf8'));
const { portfolioHTML, FieldCases } = runInNewContext([...scripts, '({ portfolioHTML, FieldCases })'].join('\n'));
function example(batch = FieldCases.list[0]) {
  const { rows, payable } = FieldCases.audit(batch);
  return {
    v: 1, caseId: batch.id,
    first: { choices: Object.fromEntries(rows.map(row => [row.id, row.reason])), payable, hints: 0, help: false },
    memo: 'PRIVATE_INITIAL_DRAFT', reply: 'PRIVATE_REPLY',
    review: { ratings: [2, 0, 1], feedback: 'PRIVATE_COUNSELOR_NOTE' },
    revision: 'Release only the matched invoices. Hold the rest until purchasing verifies the discrepancies.',
  };
}

function corrected(batch) {
  const { choices, payable } = example(batch).first;
  return { choices, payable };
}

test('the shareable sample requires a review, a changed memo and a complete recheck even for a perfect first pass', () => {
  const packet = example();
  assert.throws(() => portfolioHTML({ ...packet, review: null, revision: null }, corrected()), /review/i);
  assert.throws(() => portfolioHTML({ ...packet, revision: null }, corrected()), /revis/i);
  assert.throws(() => portfolioHTML({ ...packet, revision: '   ' }, corrected()));
  assert.throws(() => portfolioHTML({ ...packet, memo: 'First draft', revision: ' First   draft ' }, corrected()), /revis/i);
  assert.throws(() => portfolioHTML(packet));
  assert.throws(() => portfolioHTML(packet, { ...corrected(), payable: 70241 }), /amount/i);
  const wrong = corrected();
  wrong.choices.G05 = 'pay';
  assert.throws(() => portfolioHTML(packet, wrong), /decisions/i);
});

test('a missed duplicate and incorrect first release stay visible after revision', () => {
  const packet = example();
  packet.first.choices.G05 = 'pay';
  packet.first.payable += 17460;
  packet.first.hints = 2;
  packet.first.help = true;
  const doc = new JSDOM(portfolioHTML(packet, corrected())).window.document;
  assert.match(doc.body.textContent, /1 decision changed/);
  assert.match(doc.body.textContent, /7 decisions and the release amount were checked after feedback, not independently/);
  assert.deepEqual(Array.from(doc.querySelectorAll('dd'), el => el.textContent), ['$1,598.35', '$702.40', '$895.95']);
  assert.match(doc.body.textContent, /First pass: \$877\.00 to release \(\$174\.60 above/);
  assert.match(doc.body.textContent, /6 of 7 decisions/);
  const missed = doc.querySelector('.miss').closest('li').textContent;
  assert.match(missed, /G05[\s\S]+Hold · Duplicate submission[\s\S]+First: Release[\s\S]+G01/);
  assert.match(doc.querySelector('footer').textContent, /Guided hints used: 2 · Outside help: reported/);
});

test('all three cases share only the revised, inert text and the public checks', () => {
  for (const batch of FieldCases.list) {
    const packet = example(batch);
    packet.revision = 'Evidence & next steps: </p><img src="bad"><script>alert(1)</script>';
    const html = portfolioHTML(packet, corrected(batch));
    const doc = new JSDOM(html).window.document;
    assert.doesNotMatch(html, /PRIVATE_|ratings|\[2,\s*0,\s*1\]/i);
    assert.match(doc.body.textContent, /0 decisions changed/);
    assert.equal(doc.querySelector('.memo').textContent, packet.revision);
    assert.equal(doc.querySelector('script, img, [href], [src], form, iframe'), null);
    assert.match(doc.querySelector('meta[http-equiv]').content, /default-src 'none'/);
    assert.equal(doc.querySelectorAll('li').length, batch.invoices.length);
    assert.match(doc.body.textContent, /7 of 7 decisions/);
    assert.match(doc.body.textContent, /Outside help: none reported/);
    assert.equal(doc.querySelector('.miss'), null);
  }
});
