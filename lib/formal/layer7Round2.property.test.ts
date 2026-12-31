import test from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';

import {
  recapRetryAfterCrash,
  runAlertSchedule,
  runRecapSchedule,
  runSeatCapSchedule,
  validHourIds,
  writeHoursBatch,
  type HoursRow,
} from './layer7Round2Models';

const actorSchedule = (actors: number, maxLen: number) =>
  fc.array(fc.integer({ min: 0, max: actors - 1 }), { minLength: 1, maxLength: maxLen });

test('check-then-act seat claims can stamp more sponsored seats than the cap', async () => {
  const counterexample = runSeatCapSchedule([0, 1, 0, 1], 2, 1, 'check-then-act');
  assert.equal(counterexample.stamped, 2);
  assert.ok(counterexample.stamped > 1);

  const samples = await fc.sample(actorSchedule(3, 18), { numRuns: 200, seed: 3086 });
  assert.ok(
    samples.some((schedule) => runSeatCapSchedule(schedule, 3, 1, 'check-then-act').stamped > 1),
    'fast-check should find a check-then-act overshoot',
  );
});

test('locked seat claims never stamp more sponsored seats than the cap', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 4 }),
      fc.integer({ min: 0, max: 3 }),
      actorSchedule(4, 32),
      (signups, cap, schedule) => {
        const state = runSeatCapSchedule(schedule, signups, cap, 'locked');
        assert.ok(state.stamped <= cap);
        assert.equal(state.stamped, state.used);
      },
    ),
    { numRuns: 120 },
  );
});

test('null seat cap stays uncapped under either claim order', () => {
  fc.assert(
    fc.property(actorSchedule(3, 18), (schedule) => {
      const raced = runSeatCapSchedule(schedule, 3, null, 'check-then-act');
      const locked = runSeatCapSchedule(schedule, 3, null, 'locked');
      assert.equal(raced.stamped, 3);
      assert.equal(locked.stamped, 3);
    }),
    { numRuns: 40 },
  );
});

test('overlapping at-risk cron runs can open two alerts for one member', async () => {
  const counterexample = runAlertSchedule([0, 1, 0, 1], 2, 'check-then-act');
  assert.equal(counterexample.openCount, 2);

  const samples = await fc.sample(actorSchedule(3, 18), { numRuns: 200, seed: 3086 });
  assert.ok(
    samples.some((schedule) => runAlertSchedule(schedule, 3, 'check-then-act').openCount > 1),
    'fast-check should find a duplicate open alert',
  );
});

test('unique-index at-risk persist keeps at most one open alert per member', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 4 }), actorSchedule(4, 32), (runs, schedule) => {
      const state = runAlertSchedule(schedule, runs, 'unique-index');
      assert.ok(state.openCount <= 1);
    }),
    { numRuns: 120 },
  );
});

test('overlapping weekly-recap runs can send two recaps for one member-week', async () => {
  const counterexample = runRecapSchedule([0, 1, 0, 1, 0, 1], 2, 'send-then-mark');
  assert.equal(counterexample.sends, 2);

  const samples = await fc.sample(actorSchedule(3, 24), { numRuns: 200, seed: 3086 });
  assert.ok(
    samples.some((schedule) => runRecapSchedule(schedule, 3, 'send-then-mark').sends > 1),
    'fast-check should find a duplicate recap send',
  );
});

test('a weekly-recap retry after send-before-mark sends a second recap', () => {
  const retry = recapRetryAfterCrash('send-then-mark');
  assert.equal(retry.sends, 2);
});

test('claim-then-send weekly recap delivers at most one recap per member-week', () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 4 }), actorSchedule(4, 32), (runs, schedule) => {
      const state = runRecapSchedule(schedule, runs, 'claim-then-send');
      assert.ok(state.sends <= 1);
    }),
    { numRuns: 120 },
  );
  assert.equal(recapRetryAfterCrash('claim-then-send').sends, 1);
});

const hoursRow: fc.Arbitrary<HoursRow> = fc.record({
  id: fc.uuid(),
  hours: fc.oneof(
    fc.double({ min: 0, max: 40, noNaN: true, noDefaultInfinity: true }),
    fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, -1, 1_000_000),
  ),
});

test('one bad hours row currently drops the valid rows in the same batch', () => {
  const rows: HoursRow[] = [
    { id: 'good-a', hours: 1.5 },
    { id: 'bad', hours: 1_000_000 },
    { id: 'good-b', hours: 2 },
  ];
  assert.deepEqual(writeHoursBatch(rows, 'batch-all-or-nothing'), []);
  assert.deepEqual(validHourIds(rows), ['good-a', 'good-b']);
});

test('skipping a bad hours row still writes every valid row', () => {
  fc.assert(
    fc.property(fc.array(hoursRow, { minLength: 1, maxLength: 12 }), (rows) => {
      const written = writeHoursBatch(rows, 'skip-bad-row');
      assert.deepEqual(written, validHourIds(rows));
    }),
    { numRuns: 80 },
  );
});

test('an all-valid hours batch writes every row under either writer', () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          id: fc.uuid(),
          hours: fc.double({ min: 0, max: 40, noNaN: true, noDefaultInfinity: true }),
        }),
        { minLength: 1, maxLength: 12 },
      ),
      (rows) => {
        const ids = rows.map((row) => row.id);
        assert.deepEqual(writeHoursBatch(rows, 'batch-all-or-nothing'), ids);
        assert.deepEqual(writeHoursBatch(rows, 'skip-bad-row'), ids);
      },
    ),
    { numRuns: 40 },
  );
});
