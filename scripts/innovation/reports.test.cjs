const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const { scenarios, reportRows, readCents, grade, dataset } = runInNewContext(
  readFileSync(join(__dirname, 'reports.js'), 'utf8') +
  '\n({ scenarios, reportRows, readCents, grade, dataset })',
);

test('all three reports and their independent counterparts have one correctable error and no shared orders', () => {
  assert.equal(scenarios.length, 3);
  const ids = new Set();
  for (const scenario of scenarios) {
    for (const independent of [false, true]) {
      const rows = reportRows(scenario, independent);
      const errors = rows.filter(row => row.qty * row.cents !== row.shown);
      assert.equal(errors.length, 1, scenario.title);
      const [wrong] = errors;
      const total = wrong.qty * wrong.cents;
      assert.equal(grade(rows, wrong.id, total).correct, true);
      assert.equal(grade(rows, wrong.id, total + 1).correct, false);
      assert.equal(grade(rows, rows.find(row => row !== wrong).id, total).correct, false);
      const lines = dataset(rows).trim().split('\r\n').slice(1);
      assert.equal(lines.length, rows.length);
      for (const [i, row] of rows.entries()) {
        assert.equal(ids.has(row.id), false);
        ids.add(row.id);
        const [id, qty, price, shown] = lines[i].split(',');
        assert.deepEqual([id, Number(qty), readCents(price), readCents(shown)], [row.id, row.qty, row.cents, row.shown]);
      }
    }
  }
});

test('order 1043 requires the corrected 100 dollars, not the 50 dollar overstatement', () => {
  const rows = reportRows(scenarios[0], false);
  assert.equal(grade(rows, '1043', readCents('$100.00')).correct, true);
  assert.equal(grade(rows, '1043', readCents('50')).correct, false);
  assert.equal(readCents(' 0.29 '), 29);
  assert.equal(readCents('4.5'), 450);
  for (const bad of ['', ' ', '1,2', '1e2', '-50', '1.009', '5x20', '=100']) assert.equal(readCents(bad), null);
});
