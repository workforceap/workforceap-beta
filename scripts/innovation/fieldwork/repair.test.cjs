const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const Repair = runInNewContext(
  ['cases.js', 'evidence.js', 'repair.js'].map(file => readFileSync(join(__dirname, file), 'utf8')).join('\n') +
    '\nRepair',
);

function edits() {
  return {
    choices: { I01: 'math', I02: 'pay', I03: 'missing', I04: 'pay', I05: 'pay', I06: 'mismatch', I07: 'duplicate' },
    payable: 90700,
  };
}
function sample() {
  return {
    v: 1, caseId: 'independent', first: { ...edits(), hints: 0, help: false },
    memo: 'Release $907.', reply: 'Await a signed order.', revision: null,
    review: { ratings: [1, 2, 0], feedback: 'Check the repeated invoice.' },
  };
}

test('an equal-value duplicate swap fails at $907; repairs never rewrite the first submission', () => {
  const packet = sample();
  Object.assign(packet.first.choices, { I05: 'duplicate', I07: 'pay' });
  const original = structuredClone(packet);
  const wrong = { choices: packet.first.choices, payable: 90700 };
  assert.deepEqual(structuredClone(Repair.check(packet, wrong)), {
    ready: false, amountCorrect: true, changed: [], remaining: ['I05', 'I07'], matched: 5,
  });
  const fixed = edits();
  assert.deepEqual(structuredClone(Repair.check(packet, fixed)), {
    ready: true, amountCorrect: true, changed: ['I05', 'I07'], remaining: [], matched: 7,
  });
  assert.deepEqual(packet, original);
  assert.deepEqual(fixed, edits());
});

test('checking every row does not waive the amount or permit newly introduced errors', () => {
  const packet = sample();
  const correction = edits();
  correction.payable++;
  assert.deepEqual(structuredClone(Repair.check(packet, correction)), {
    ready: false, amountCorrect: false, changed: [], remaining: [], matched: 7,
  });
  correction.payable--;
  correction.choices.I03 = 'math';
  assert.deepEqual(structuredClone(Repair.check(packet, correction)), {
    ready: false, amountCorrect: true, changed: ['I03'], remaining: ['I03'], matched: 6,
  });
  assert.equal(Repair.check(packet, edits()).ready, true);
});

test('no review, forged packet, invalid decisions, missing rows or non-cent inputs cannot bypass a check', () => {
  const packet = sample();
  assert.throws(() => Repair.check({ ...packet, review: null }, edits()), /review/i);
  assert.throws(() => Repair.check({ ...packet, ready: true }, edits()));
  const missing = edits();
  delete missing.choices.I02;
  for (const bad of [
    null, undefined, missing, {}, { ...edits(), ready: true },
    { ...edits(), choices: { ...edits().choices, I08: 'pay' } },
    { ...edits(), choices: { ...edits().choices, I05: 'approve' } },
    ...[-1, 90.7, NaN, '90700', Number.MAX_SAFE_INTEGER + 1].map(payable => ({ ...edits(), payable })),
  ]) assert.throws(() => Repair.check(packet, bad));
});
