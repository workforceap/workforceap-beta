import test from 'node:test';
import assert from 'node:assert/strict';
import { checkExam, examReferences } from './examGuidance';

test('English CySA+ stop is inclusive and does not cancel other translations or substitute V4', () => {
  assert.equal(checkExam('CS0-003', 'en', '2026-12-21').status, 'listed');
  const english = checkExam('cs0-003', 'en-US', '2026-12-22');
  assert.equal(english.status, 'stop');
  assert.equal(english.code, 'CS0-003');
  assert.ok(english.exam?.sources[0].endsWith('/cybersecurity-analyst/v3/'));
  for (const language of ['es', 'pt-BR', 'ja']) {
    assert.equal(checkExam('CS0-003', language, '2027-03-22').status, 'listed');
    assert.equal(checkExam('CS0-003', language, '2027-03-23').status, 'stop');
  }
  assert.equal(checkExam('CS0-004', 'en', '2026-06-22').status, 'stop');
  assert.equal(checkExam('CS0-004', 'en', '2026-06-23').status, 'listed');
});

test('a new Security+ launch does not retire the active track; stale evidence cannot clear guidance', () => {
  assert.equal(checkExam('SY0-701', 'en', '2026-12-28').status, 'listed');
  assert.equal(checkExam('SY0-801', 'en', '2026-12-28').status, 'listed');
  assert.equal(checkExam('SY0-701', 'en', '2027-06-11').status, 'stop');
  assert.equal(checkExam('SY0-701', 'es', '2027-06-11').status, 'review');
  assert.equal(checkExam('SY0-701', 'es', '2027-08-13').status, 'stop');
  assert.equal(checkExam('N10-009', 'en', '2027-12-31').status, 'review');
});

test('AWS cutoff is after October 15, only for the affected languages', () => {
  assert.notEqual(checkExam('AIF-C01', 'de', '2026-10-15').status, 'stop');
  assert.equal(checkExam('AIF-C01', 'de-DE', '2026-10-16').status, 'stop');
  assert.equal(checkExam('AIF-C01', 'it', '2026-12-28').status, 'stop');
  assert.equal(checkExam('AIF-C01', 'en', '2026-12-28').status, 'listed');
  assert.equal(checkExam('AIF-C01', 'pt-PT', '2026-12-28').status, 'review');
});

test('missing evidence never clears an appointment, and impossible dates fail validation', () => {
  for (const code of ['ITF+', 'Tech+', 'CySA+', 'N10-099', 'FC0-U71-CE']) {
    assert.equal(checkExam(code, 'en', '2026-12-28').status, 'review');
  }
  assert.equal(checkExam('CS0-004', 'fr', '2026-12-28').status, 'review');
  assert.throws(() => checkExam('CS0-003', 'en', '2026-02-29'), /appointment date/);
  assert.throws(() => checkExam('CS0-003', 'en', '0000-01-01'), /appointment date/);
  assert.throws(() => checkExam('CS0-003', '', '2026-12-28'), RangeError);
});

test('pasted exam codes keep the full variant and use the same retirement rule as scanned codes', () => {
  for (const separator of ['‑', '–', '—', '−', ' - ', ' ']) {
    const extended = 'FC0' + separator + 'U71' + separator + 'CE';
    const retired = 'CS0' + separator + '003';
    assert.deepEqual(examReferences(extended + ', ' + retired), ['FC0-U71-CE', 'CS0-003']);
    assert.equal(checkExam(extended, 'en', '2026-12-28').status, 'review');
    assert.equal(checkExam(retired, 'en-US', '2026-12-28').status, 'stop');
    assert.equal(checkExam(retired, 'es-MX', '2026-12-28').status, 'listed');
  }
  assert.equal(checkExam('FC0-U71-unknown', 'en', '2026-12-28').status, 'review');
});

test('the verification horizon uses calendar days; a known retirement still wins after 90 days', () => {
  assert.equal(checkExam('N10-009', 'en', '2027-03-28').status, 'listed');
  assert.equal(checkExam('N10-009', 'en', '2027-03-29').status, 'review');
  assert.equal(checkExam('CS0-003', 'pt-BR', '2027-03-29').status, 'stop');
});

test('material scan detects name conflicts, unpublished codes and typographic dashes without matching job identifiers', () => {
  assert.deepEqual(examReferences('Tech+ (was ITF+). CySA+ CS0‑003, cs0-003; fc0-u71-ce SY0-999 N10 009 AIF-C01'),
    ['CS0-003', 'FC0-U71-CE', 'SY0-999', 'N10-009', 'AIF-C01', 'TECH+', 'ITF+', 'CYSA+']);
  assert.deepEqual(examReferences('13-1111.00 CMS-1500 practice-exam-for-comptia-itf-plus-certification'), []);
});
