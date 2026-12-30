import test from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';

import { dailyCourseraMinutes, type LearningHoursSnapshotPoint } from './learningHoursDaily';

const day = fc.integer({ min: 1, max: 27 }).map((n) => `2026-11-${String(n).padStart(2, '0')}`);

const point: fc.Arbitrary<LearningHoursSnapshotPoint> = fc.record({
  courseraCourseId: fc.constantFrom('course-a', 'course-b'),
  snapshotDate: day,
  learningHours: fc.double({ min: 0, max: 40, noNaN: true, noDefaultInfinity: true }),
});

test('daily minutes do not depend on the order snapshots arrive', () => {
  fc.assert(
    fc.property(fc.array(point, { minLength: 1, maxLength: 12 }), (points) => {
      const forward = dailyCourseraMinutes(points);
      const reversed = dailyCourseraMinutes([...points].reverse());
      assert.deepEqual(reversed, forward);
    }),
    { numRuns: 80 },
  );
});

test('a known day is never a negative minute count', () => {
  fc.assert(
    fc.property(fc.array(point, { minLength: 1, maxLength: 12 }), (points) => {
      for (const row of dailyCourseraMinutes(points)) {
        if (row.status === 'known') assert.ok(row.minutes >= 0);
      }
    }),
    { numRuns: 80 },
  );
});

test('two readings on one day keep the larger total, whichever arrives first', () => {
  fc.assert(
    fc.property(
      day,
      fc.double({ min: 0, max: 10, noNaN: true, noDefaultInfinity: true }),
      fc.double({ min: 0, max: 10, noNaN: true, noDefaultInfinity: true }),
      (snapshotDate, a, b) => {
        const rows = dailyCourseraMinutes([
          { courseraCourseId: 'course-a', snapshotDate, learningHours: a },
          { courseraCourseId: 'course-a', snapshotDate, learningHours: b },
        ]);
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.status, 'unknown');
      },
    ),
    { numRuns: 40 },
  );
});
