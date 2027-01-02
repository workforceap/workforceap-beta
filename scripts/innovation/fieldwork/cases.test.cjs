const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { runInNewContext } = require('node:vm');

const { list, audit, csv } = runInNewContext(readFileSync(join(__dirname, 'cases.js'), 'utf8') + '\nFieldCases');

test('reconciles the three hand-solved registers, preserving intake order and holding billed amounts', () => {
  const expected = {
    guided: [70240, 89595, 159835, 'G01:pay G02:mismatch G03:pay G04:missing G05:duplicate G06:math G07:pay'],
    independent: [90700, 71160, 161860, 'I01:math I02:pay I03:missing I04:pay I05:pay I06:mismatch I07:duplicate'],
    'follow-up': [80310, 103600, 183910, 'F01:missing F02:pay F03:mismatch F04:duplicate F05:pay F06:pay F07:math'],
  };
  assert.deepEqual(Array.from(list, item => item.id), Object.keys(expected));
  const previousPOs = new Set();
  for (const batch of list) {
    const { payable, held, billed, rows } = audit(batch);
    const actual = rows.map(row => row.id + ':' + row.reason).join(' ');
    assert.deepEqual([payable, held, billed, actual], expected[batch.id]);
    assert.equal(billed, batch.invoices.reduce((sum, bill) => sum + bill.total, 0));
    assert.equal(payable + held, billed);
    for (const order of batch.orders) {
      assert.ok(!previousPOs.has(order.po), 'fresh purchase orders in each check');
      previousPOs.add(order.po);
    }
  }
});

test('hold the later copy even if the original was held; vendor and invoice jointly identify a duplicate', () => {
  const batch = list[0];
  const original = batch.invoices[3]; // No matching PO.
  const copy = { ...original, id: 'late', po: 'PO-3102', total: 100 };
  const otherVendor = { ...batch.invoices[2], invoice: original.invoice };
  const { rows, payable } = audit({ orders: batch.orders, invoices: [original, copy, otherVendor] });
  assert.deepEqual(Array.from(rows, r => r.reason), ['missing', 'duplicate', 'pay']);
  assert.match(rows[1].explanation, /G04/);
  assert.equal(payable, 21000);
});

test('reject a wrong vendor, give PO mismatch priority over arithmetic, and hold even a one-cent shortfall', () => {
  const { orders, invoices } = list[0];
  const sample = invoices[0];
  for (const [patch, reason] of [
    [{ vendor: 'Other' }, 'mismatch'],
    [{ unit: sample.unit - 1 }, 'mismatch'],
    [{ qty: sample.qty + 1 }, 'mismatch'],
    [{ total: sample.total - 1 }, 'math'],
  ]) {
    const bill = { ...sample, ...patch };
    const result = audit({ orders, invoices: [bill] });
    assert.equal(result.rows[0].reason, reason);
    assert.equal(result.payable, 0);
    assert.equal(result.held, bill.total);
  }
});

test('CSV exports preserve each intake ID, original amount and order without disclosing a verdict', () => {
  for (const batch of list) {
    for (const kind of ['orders', 'invoices']) {
      const [header, ...lines] = csv(batch, kind).trimEnd().split('\r\n');
      assert.equal(header, kind === 'orders'
        ? 'PO,Vendor,Quantity,Unit price USD'
        : 'Intake ID,Invoice,PO,Vendor,Quantity,Unit price USD,Billed USD');
      assert.equal(lines.length, batch[kind].length);
      lines.forEach((line, i) => {
        const row = batch[kind][i];
        const fields = line.split(',');
        if (kind === 'invoices') {
          assert.deepEqual(fields.splice(0, 2), [row.id, row.invoice]);
          assert.equal(Math.round(Number(fields.pop()) * 100), row.total);
        }
        assert.equal(Math.round(Number(fields.pop()) * 100), row.unit);
        assert.deepEqual(fields, [row.po, row.vendor, String(row.qty)]);
      });
    }
  }
  const name = 'Ink, "Paper" and More';
  assert.match(csv({ orders: [{ ...list[0].orders[0], vendor: name }] }, 'orders'), /"Ink, ""Paper"" and More"/);
  assert.throws(() => csv(list[0], 'payments'), /orders or invoices/);
});
