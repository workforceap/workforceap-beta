const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const { summarize } = runInNewContext(
  ['cases.js', 'evidence.js', 'comparison.js'].map(file => readFileSync(join(__dirname, file), 'utf8')).join('\n') +
    '\nComparison',
);

function packet(caseId) {
  const [payable, choices] = {
    guided: [70240, { G01: 'pay', G02: 'mismatch', G03: 'pay', G04: 'missing', G05: 'duplicate', G06: 'math', G07: 'pay' }],
    independent: [90700, { I01: 'math', I02: 'pay', I03: 'missing', I04: 'pay', I05: 'pay', I06: 'mismatch', I07: 'duplicate' }],
    'follow-up': [80310, { F01: 'missing', F02: 'pay', F03: 'mismatch', F04: 'duplicate', F05: 'pay', F06: 'pay', F07: 'math' }],
  }[caseId];
  return {
    v: 1, caseId, first: { choices, payable, hints: 0, help: false },
    memo: 'PRIVATE_MEMO', reply: 'PRIVATE_REPLY', review: null, revision: null,
  };
}

test('swapping an invoice for its equal-value duplicate hides neither mistake; hold reasons are distinct', () => {
  const item = packet('independent');
  Object.assign(item.first.choices, { I05: 'duplicate', I07: 'pay', I03: 'math' });
  item.review = { ratings: [0, 1, 2], feedback: 'PRIVATE_FEEDBACK' };
  item.revision = 'PRIVATE_REVISION';
  const result = summarize([item]);
  assert.deepEqual(structuredClone(result.rows[0]), {
    caseId: 'independent', matched: 4, total: 7, amountCorrect: true, unsafe: 1,
    unnecessary: 1, wrongReason: 1, hints: 0, help: false, reviewed: true,
  });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|ratings|feedback|revision/i);
});

test('signed differences use only the two checks, in case order, independent of dollars and guided help', () => {
  const guided = packet('guided');
  guided.first.hints = 3;
  guided.first.help = true;
  const earlier = packet('independent');
  const later = packet('follow-up');
  later.first.payable++;
  const exact = summarize([later, earlier]);
  assert.equal(exact.delta, 0);
  assert.equal(exact.reason, null);
  assert.equal(exact.rows[1].amountCorrect, false);
  later.first.choices.F01 = 'pay';
  const compared = summarize([later, guided, earlier]);
  assert.deepEqual(Array.from(compared.rows, row => row.caseId), ['guided', 'independent', 'follow-up']);
  assert.equal(compared.rows[0].hints, 3);
  assert.equal(compared.delta, -1);
  earlier.first.choices.I01 = 'pay';
  earlier.first.choices.I03 = 'pay';
  assert.equal(summarize([later, earlier]).delta, 1);
});

test('gaps and outside help withhold the difference but preserve case rows', () => {
  const one = packet('independent');
  const two = packet('follow-up');
  for (const selected of [[], [one], [packet('guided'), two]]) {
    const { rows, delta, reason } = summarize(selected);
    assert.equal(rows.length, selected.length);
    assert.equal(delta, null);
    assert.match(reason, /both/);
  }
  for (const item of [one, two]) {
    item.first.help = true;
    const { rows, delta, reason } = summarize([one, two]);
    assert.equal(rows.length, 2);
    assert.equal(delta, null);
    assert.match(reason, /help/);
    item.first.help = false;
  }
});

test('reject duplicate, incomplete, unsupported and forged summaries before any comparison', () => {
  const one = packet('independent');
  assert.throws(() => summarize([one, structuredClone(one)]), /one file/);
  for (const bad of [null, one, [one, null], [one, one, one, one], [undefined], [{ ...one, matched: 7 }],
    [{ ...one, caseId: 'other' }], [{ ...one, first: { ...one.first, hints: 1 } }]]) {
    assert.throws(() => summarize(bad));
  }
  delete one.first.choices.I06;
  assert.throws(() => summarize([one]));
});
