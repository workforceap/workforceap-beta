import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDraftRows, buildLabRows } from './draft-rows';

test('blank or non-numeric minutes is an error, never 0', () => {
  for (const minutes of ['', '   ', 'abc', '-5', '1.5']) {
    assert.throws(() => buildDraftRows([{ date: '2026-11-09', minutes, code: '' }]), /not 0|whole minutes/, JSON.stringify(minutes));
  }
});
test('valid minutes and codes map through; code ignores minutes', () => {
  assert.deepEqual(buildDraftRows([{ date: '2026-11-09', minutes: ' 270 ', code: '' }, { date: '2026-11-10', minutes: '', code: 'A' }]),
    [{ date: '2026-11-09', minutes: 270 }, { date: '2026-11-10', code: 'A' }]);
  assert.deepEqual(buildDraftRows([{ date: '2026-11-09', minutes: '0', code: '' }]), [{ date: '2026-11-09', minutes: 0 }]);
});
test('Lab hours: blank is left out, quarter hours map through, anything else is an error', () => {
  assert.deepEqual(buildLabRows([{ date: '2026-11-09', lab: '' }, { date: '2026-11-10', lab: ' 1.5 ' }, { date: '2026-11-11', lab: '0' }]),
    [{ date: '2026-11-10', hours: 1.5 }, { date: '2026-11-11', hours: 0 }]);
  for (const lab of ['abc', '-1', '25', '1.3', '1.333']) {
    assert.throws(() => buildLabRows([{ date: '2026-11-09', lab }]), /Lab hours/, lab);
  }
});
