const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const { Evidence, FieldCases } = runInNewContext(
  ['cases.js', 'evidence.js'].map(file => readFileSync(join(__dirname, file), 'utf8')).join('\n') +
    '\n({ Evidence, FieldCases })',
);

function sample() {
  return {
    v: 1, caseId: 'guided',
    first: {
      choices: { G01: 'pay', G02: 'mismatch', G03: 'pay', G04: 'missing', G05: 'duplicate', G06: 'math', G07: 'pay' },
      payable: 70240, hints: 2, help: true,
    },
    memo: 'Release $702.40. G05 repeats the Northline invoice already submitted as G01.',
    reply: 'Hold G02 until purchasing verifies the amended rate in writing.',
    review: null, revision: null,
  };
}

test('recomputes the row decisions and the submitted amount separately, including after review', () => {
  const packet = sample();
  assert.deepEqual(structuredClone(Evidence.score(packet)), {
    matched: 7, total: 7, amountCorrect: true, expected: 70240, held: 89595, billed: 159835,
  });
  packet.first.choices.G05 = 'pay';
  packet.review = { ratings: [2, 2, 2], feedback: 'Please check the later copy.' };
  packet.revision = 'I would hold G05 as the second submission.';
  const score = Evidence.score(Evidence.parse(JSON.stringify(packet)));
  assert.equal(score.matched, 6);
  assert.equal(score.amountCorrect, true);
  packet.first.payable++;
  assert.equal(Evidence.score(packet).amountCorrect, false);
});

test('a reviewer receives a detached copy with the reported help and literal message intact', () => {
  const packet = sample();
  packet.review = { ratings: [2, 0, 1], feedback: '  Describe who will follow up.  ' };
  packet.reply = '  <b>Hold</b> & request the invoice.  ';
  const copy = Evidence.check(packet);
  assert.equal(copy.reply, '<b>Hold</b> & request the invoice.');
  assert.equal(copy.review.feedback, 'Describe who will follow up.');
  copy.review.ratings[0] = 0;
  copy.first.choices.G01 = 'math';
  copy.first.help = false;
  assert.deepEqual(packet.review.ratings, [2, 0, 1]);
  assert.equal(packet.first.choices.G01, 'pay');
  assert.equal(packet.first.help, true);
  assert.equal(copy.first.hints, 2);
});

test('outside help can be disclosed in an independent case; guided hints and cross-case rows cannot transfer', () => {
  for (const source of FieldCases.list.filter(item => item.id !== 'guided')) {
    const packet = { ...sample(), caseId: source.id };
    packet.first.hints = 0;
    assert.throws(() => Evidence.check(packet), /invoice decisions/);
    packet.first.choices = Object.fromEntries(source.invoices.map(row => [row.id, 'pay']));
    assert.equal(Evidence.parse(JSON.stringify(packet)).first.help, true);
    packet.first.hints = 1;
    assert.throws(() => Evidence.score(packet), /hints/);
  }
});

test('rejects missing, inherited, unknown and malformed fields instead of trusting imported judgments', () => {
  const { first } = sample();
  const { G07, ...partial } = first.choices;
  const inherited = Object.assign(Object.create({ G07 }), partial);
  for (const changes of [
    { choices: partial }, { choices: inherited }, { choices: { ...first.choices, G08: 'pay' } },
    { choices: { ...first.choices, G07: 'constructor' } }, { choices: { ...first.choices, G07: ['pay'] } },
    { hints: 4 }, { hints: 0.5 }, { hints: -1 }, { help: 0 }, { score: 100 },
    { payable: -1 }, { payable: 7.1 }, { payable: '70240' }, { payable: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.throws(() => Evidence.check({ ...sample(), first: { ...first, ...changes } }));
  }
  for (const changes of [
    { v: 2 }, { caseId: 'demo' }, { memo: ' ' }, { reply: 'x'.repeat(601) },
    { score: 7 }, { revision: 'I fixed it.' }, { review: { ratings: [2, 2, 2], feedback: ' ' } },
  ]) {
    assert.throws(() => Evidence.parse(JSON.stringify({ ...sample(), ...changes })));
  }
  const poison = JSON.stringify(sample()).replace('{"v":', '{"__proto__":{"approved":true},"v":');
  assert.throws(() => Evidence.parse(poison), /work sample/);
  assert.throws(() => Evidence.parse('{bad'), /JSON/);
  assert.throws(() => Evidence.parse(' '.repeat(33000) + JSON.stringify(sample())), /small/);
});

test('review requires a complete three-criterion rubric and a bounded response before revision', () => {
  const packet = sample();
  const review = { ratings: [2, 1, 0], feedback: 'a'.repeat(900) };
  packet.revision = 'b'.repeat(900);
  assert.equal(Evidence.check({ ...packet, review }).revision.length, 900);
  for (const ratings of [[2, 0], [1, 2, 3], [2, , 0], [1.5, 2, 0], ['0', 1, 2]]) {
    assert.throws(() => Evidence.check({ ...packet, review: { ...review, ratings } }), /rating/);
  }
  assert.throws(() => Evidence.check({ ...packet, review, revision: ' ' }), /revision/);
  assert.throws(() => Evidence.check({ ...packet, review: { ...review, feedback: 'a'.repeat(901) } }), /feedback/);
});
