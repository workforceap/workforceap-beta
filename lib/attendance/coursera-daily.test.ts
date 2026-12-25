import test from 'node:test';
import assert from 'node:assert/strict';

import { courseraTimesheetDays, dayBefore, roundUpToHour } from './coursera-daily';

const week = ['2026-12-28', '2026-12-29', '2026-12-30'];

test('roundUpToHour: any part of an hour is a full hour, zero stays zero', () => {
  assert.equal(roundUpToHour(0), 0);
  assert.equal(roundUpToHour(1), 1);
  assert.equal(roundUpToHour(60), 1);
  assert.equal(roundUpToHour(61), 2);
  assert.equal(roundUpToHour(130), 3); // the director's example: 2 h 10 min prints 3
  assert.throws(() => roundUpToHour(-1));
  assert.throws(() => roundUpToHour(Number.NaN));
});

test('sums known minutes across courses, then rounds up once', () => {
  const days = courseraTimesheetDays(week, [
    { courseraCourseId: 'a', snapshotDate: '2026-12-27', learningHours: 1 },
    { courseraCourseId: 'b', snapshotDate: '2026-12-27', learningHours: 2 },
    { courseraCourseId: 'a', snapshotDate: '2026-12-28', learningHours: 1.5 }, // +30
    { courseraCourseId: 'b', snapshotDate: '2026-12-28', learningHours: 2.5 }, // +30
  ]);
  assert.deepEqual(days[0], {
    date: '2026-12-28', courseraMinutes: 60, courseraHours: 1, incomplete: false, spansGap: false, labHours: null,
  });
});

test('a day with no reading or only a first reading prints nothing, never 0', () => {
  const days = courseraTimesheetDays(week, [
    { courseraCourseId: 'a', snapshotDate: '2026-12-29', learningHours: 4 },
  ]);
  assert.equal(days[0].courseraHours, null); // no reading at all
  assert.equal(days[1].courseraHours, null); // first reading only
  assert.equal(days[1].incomplete, true);
  assert.equal(days[2].courseraHours, null);
});

test('mixed known and unknown courses print the known sum and are marked incomplete', () => {
  const days = courseraTimesheetDays(week, [
    { courseraCourseId: 'a', snapshotDate: '2026-12-27', learningHours: 1 },
    { courseraCourseId: 'a', snapshotDate: '2026-12-28', learningHours: 2.2 }, // +72
    { courseraCourseId: 'new', snapshotDate: '2026-12-28', learningHours: 0.5 }, // first reading
  ]);
  assert.equal(days[0].courseraMinutes, 72);
  assert.equal(days[0].courseraHours, 2);
  assert.equal(days[0].incomplete, true);
});

test('a total that went down is unknown, and a gap is flagged on the next reading', () => {
  const days = courseraTimesheetDays(week, [
    { courseraCourseId: 'a', snapshotDate: '2026-12-27', learningHours: 3 },
    { courseraCourseId: 'a', snapshotDate: '2026-12-28', learningHours: 2 }, // decreased
    { courseraCourseId: 'a', snapshotDate: '2026-12-30', learningHours: 3 }, // +60 across a missed night
  ]);
  assert.equal(days[0].courseraHours, null);
  assert.equal(days[0].incomplete, true);
  assert.equal(days[1].courseraHours, null);
  assert.equal(days[2].courseraHours, 1);
  assert.equal(days[2].spansGap, true);
});

test('lab hours sit on their own line and are validated', () => {
  const days = courseraTimesheetDays(week, [], [{ date: '2026-12-29', hours: 1 }]);
  assert.equal(days[1].labHours, 1);
  assert.equal(days[1].courseraHours, null);
  assert.throws(() => courseraTimesheetDays(week, [], [{ date: '2027-01-05', hours: 1 }]), /LAB_OUTSIDE_PERIOD/);
  assert.throws(() => courseraTimesheetDays(week, [], [{ date: '2026-12-29', hours: 25 }]), /INVALID_LAB_HOURS/);
  assert.throws(() => courseraTimesheetDays(week, [], [{ date: '2026-12-29', hours: 1 }, { date: '2026-12-29', hours: 2 }]), /DUPLICATE_LAB_DATE/);
});

test('dayBefore crosses month and year boundaries', () => {
  assert.equal(dayBefore('2027-01-01'), '2026-12-31');
  assert.equal(dayBefore('2026-03-01'), '2026-02-28');
});
