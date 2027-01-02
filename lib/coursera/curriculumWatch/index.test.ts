import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { curriculumWatch } from './index';
import demo from './demo.json';

const [first, last, delta, full] = demo;
const baseline = [first, last];
const mapping = first.pins![0];

test('reconcile full and incremental metadata without disturbing historical practice references', () => {
  const { reviews, watermark, pins } = curriculumWatch(demo);
  assert.deepEqual(reviews.map((r) => [r.kind, r.courseId]), [
    ['added', 'demo-sheet'], ['added', 'demo-chart'], ['modified', 'demo-sheet'], ['removed', 'demo-chart'],
  ]);
  assert.equal(watermark, 3000);
  assert.deepEqual(curriculumWatch(demo).unresolvedPins, [{ pin: mapping, reasons: ['course-unavailable'] }]);
  assert.deepEqual(pins, [mapping]);
  assert.equal(reviews[2].before?.available, true);
  assert.equal(reviews[2].after?.available, false);
  assert.equal(reviews[2].before?.modules[0].revision, 'v1');
  assert.equal(reviews[2].after?.modules[0].revision, 'v2');
  assert.deepEqual(reviews[2].affected[0].lessonIds, ['spreadsheet-detective', 'payment-desk']);
  assert.deepEqual(reviews[2].affected[0].competencyIds, [
    'spreadsheet-validation', 'ai-output-verification', 'invoice-reconciliation', 'decision-communication',
  ]);
  assert.equal(reviews[3].snapshotId, full.snapshotId);
  assert.deepEqual(reviews[3].affected, []);
});

test('interruption persists only validated pages; resume and repeated delivery match a clean run', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'wap-curriculum-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.throws(() => curriculumWatch([first, { ...last, start: 2 }], directory), /out-of-order/);
  const partial = curriculumWatch([], directory);
  assert.equal(partial.resume?.start, 1);
  assert.equal(partial.watermark, null);
  assert.deepEqual(partial.reviews, []);
  assert.deepEqual(partial.pins, []);
  assert.deepEqual(partial.unresolvedPins, []);
  assert.throws(() => curriculumWatch([delta], directory), /pending snapshot/);
  assert.throws(() => curriculumWatch([{ ...last, records: first.records }], directory), /Duplicate course/);
  assert.deepEqual(curriculumWatch(demo.slice(1), directory), curriculumWatch(demo));
  assert.deepEqual(curriculumWatch(demo, directory), curriculumWatch(demo));
  assert.deepEqual(curriculumWatch([], directory), curriculumWatch(demo));
});

test('a partial periodic full scan cannot advance the watermark or remove missing courses', () => {
  const result = curriculumWatch([...baseline, delta, { ...full, next: 1, total: 2 }]);
  assert.equal(result.resume?.snapshotId, full.snapshotId);
  assert.equal(result.watermark, 2000);
  assert.deepEqual(result.reviews, curriculumWatch([...baseline, delta]).reviews);
  assert.throws(() => curriculumWatch([...baseline, delta, { ...full, total: 2 }]), /Incomplete/);
});

test('a pin-only window reviews missing references even after an unchanged full catalog', () => {
  const noModule = { ...mapping, curriculumVersion: 'demo-v2', moduleId: 'absent' };
  const noCourse = { ...mapping, curriculumVersion: 'demo-v3', courseraCourseId: 'absent' };
  const pinOnly = { ...delta, total: 0, records: [], pins: [noModule, noCourse] };
  const unchanged = { ...full, total: 2, records: [...first.records, ...last.records] };
  const expected = [
    { pin: noModule, reasons: ['module-missing'] },
    { pin: noCourse, reasons: ['course-missing'] },
  ];
  const original = curriculumWatch(baseline);
  assert.deepEqual(original.unresolvedPins, []);
  const withPins = [...baseline, pinOnly];
  assert.deepEqual(curriculumWatch(withPins).unresolvedPins, expected);
  const result = curriculumWatch([...withPins, unchanged]);
  assert.deepEqual(result.unresolvedPins, expected);
  assert.deepEqual(result.reviews, original.reviews);
});

test('module pins may share a course but cannot change either side of its identity', () => {
  const second = { ...mapping, moduleId: 'new-module' };
  const pinOnly = { ...delta, total: 0, records: [], pins: [second] };
  assert.deepEqual(curriculumWatch([...baseline, pinOnly]).pins, [mapping, second]);
  for (const other of [{ courseraCourseId: 'other' }, { canonicalCourseSlug: 'other' }]) {
    const conflicting = { ...pinOnly, pins: [{ ...second, ...other }] };
    assert.throws(() => curriculumWatch([...baseline, conflicting]), /course identity/);
  }
});

test('module-only changes and explicit tombstones require review, even across two pinned versions', () => {
  const second = { ...mapping, curriculumVersion: 'demo-v2', competencyIds: ['new-competency'] };
  const changed = { ...delta, pins: [second], records: [{ ...delta.records[0], available: true }] };
  const deleted = {
    ...full, mode: 'incremental', modifiedSinceTimestamp: delta.throughTimestamp,
    records: [{ id: 'demo-sheet', removed: true }],
  };
  const { reviews, unresolvedPins } = curriculumWatch([...baseline, changed, deleted]);
  assert.deepEqual(unresolvedPins, [mapping, second].map((pin) => ({ pin, reasons: ['course-removed'] })));
  assert.deepEqual(reviews.map((r) => r.kind), ['added', 'added', 'modified', 'removed']);
  assert.deepEqual(reviews[0].affected, [mapping]);
  assert.deepEqual(reviews[2].affected, [mapping, second]);
  assert.deepEqual(reviews[3].affected, [mapping, second]);
  assert.equal(reviews[3].after, null);
  assert.throws(() => curriculumWatch([...baseline, { ...delta, pins: [{ ...mapping, lessonIds: [] }] }]), /rewrite/);
});

test('reject scope changes, stale or gapped windows, collection IDs, and non-catalog data', () => {
  for (const field of ['organizationId', 'courseraOrgId']) {
    assert.throws(() => curriculumWatch([...baseline, { ...delta, scope: { ...delta.scope, [field]: 'other' } }]), /scope/);
  }
  assert.throws(() => curriculumWatch([delta]), /watermark/);
  assert.throws(() => curriculumWatch([...baseline, { ...delta, modifiedSinceTimestamp: 1001 }]), /watermark/);
  assert.throws(() => curriculumWatch([...baseline, { ...delta, throughTimestamp: 999 }]), /Stale/);
  for (const extra of [{ id: 'Specialization~demo-sheet' }, { learnerEmail: 'fake@example.test' }]) {
    assert.throws(() => curriculumWatch([...baseline, { ...delta, records: [{ ...delta.records[0], ...extra }] }]), /Invalid/);
  }
});
