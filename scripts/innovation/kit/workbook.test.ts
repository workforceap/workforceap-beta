import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import JSZip from 'jszip';
import { buildWorkbook } from './workbook';

const { JSDOM } = createRequire(__filename)('jsdom');
const { DOMParser } = new JSDOM().window;
const parser: DOMParser = new DOMParser();

async function readPart(zip: JSZip, name: string) {
  const part = zip.file(name);
  assert.ok(part, 'Missing workbook part: ' + name);
  const doc = parser.parseFromString(await part.async('string'), 'application/xml');
  assert.equal(doc.querySelector('parsererror'), null, name + ' must be well-formed XML');
  return doc;
}

const source = readFileSync(join(__dirname, '../fieldwork/cases.js'), 'utf8');
type Case = { id: string; title: string; period: string };
const cases: {
  list: Case[];
  csv: (batch: Case, kind: 'invoices' | 'orders') => string;
  policy: string[];
  reasons: Record<string, string>;
} = runInNewContext(source + '\nFieldCases');

test('the same source produces a reproducible, self-contained workbook with three printable tabs', async () => {
  const bytes = await buildWorkbook();
  assert.deepEqual(bytes, await buildWorkbook());
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const book = await readPart(zip, 'xl/workbook.xml');
  const links = await readPart(zip, 'xl/_rels/workbook.xml.rels');
  const tabs = Array.from(book.querySelectorAll('sheet'));
  assert.deepEqual(tabs.map(t => t.getAttribute('name')), ['Guided', 'Independent', 'Follow-up']);
  const expected = ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml'];
  for (const tab of tabs) {
    const id = tab.getAttribute('r:id');
    const target = links.querySelector(`Relationship[Id="${id}"]`)?.getAttribute('Target');
    assert.ok(target?.startsWith('worksheets/'));
    const sheet = await readPart(zip, 'xl/' + target);
    expected.push('xl/' + target);
    assert.ok(sheet.querySelector('pageSetup[orientation="landscape"][fitToWidth="1"][fitToHeight="1"]'));
    assert.equal(sheet.querySelector('c[r="B3"] t')?.textContent, tab.getAttribute('name'));
  }
  assert.deepEqual(Object.keys(zip.files).sort(), expected.sort(), 'No extra sheets, macros or linked files');
  const styles = await readPart(zip, 'xl/styles.xml');
  for (const part of ['fonts', 'fills', 'borders', 'cellXfs', 'dxfs']) {
    const group = styles.querySelector(part);
    assert.ok(group);
    assert.equal(group.childElementCount, Number(group.getAttribute('count')));
  }
});

test('each blank practice sheet matches the downloadable CSVs, in intake order and in dollars', async () => {
  const zip = await JSZip.loadAsync(await buildWorkbook());
  for (const [index, batch] of cases.list.entries()) {
    const sheet = await readPart(zip, `xl/worksheets/sheet${index + 1}.xml`);
    const value = (at: string) => sheet.querySelector(`c[r="${at}"] :is(t,v)`)?.textContent;
    assert.equal(value('B2'), 'WorkforceAP: ' + batch.title);
    assert.equal(new Date((Number(value('C3')) - 25569) * 86400000).getTime(), Date.parse(batch.period + ' UTC'));

    for (const kind of ['invoices', 'orders'] as const) {
      const csv = cases.csv(batch, kind).trim().split('\r\n').slice(1);
      const invoices = kind === 'invoices';
      assert.equal(csv.length, invoices ? 7 : 5);
      for (const [i, line] of csv.entries()) {
        const row = i + (invoices ? 10 : 20);
        const fields = Array.from(invoices ? 'BCDEFGH' : 'BCDE', col => {
          const text = value(col + row);
          assert.ok(text);
          return (invoices ? 'GH' : 'E').includes(col) ? Number(text).toFixed(2) : text;
        });
        assert.equal(fields.join(','), line);
        if (invoices) {
          for (const col of ['I', 'J']) {
            const input = sheet.querySelector(`c[r="${col}${row}"]`);
            assert.ok(input);
            assert.equal(input.childElementCount, 0, 'No prefilled answer or evidence');
          }
        }
      }
    }
  }
});

test('the decision list and incomplete totals use the learner’s entries, not an answer key', async () => {
  const zip = await JSZip.loadAsync(await buildWorkbook());
  const { duplicate, missing, mismatch, math, pay } = cases.reasons;
  for (const [i, batch] of cases.list.entries()) {
    const sheet = await readPart(zip, `xl/worksheets/sheet${i + 1}.xml`);
    const read = (at: string, tag: string) => sheet.querySelector(`c[r="${at}"] ${tag}`)?.textContent;
    const list = sheet.querySelector('dataValidation[type="list"][sqref="I10:I16"][errorStyle="stop"] formula1');
    assert.equal(list?.textContent, '$B$28:$B$32');
    assert.equal(read('B27', 't'), cases.policy[0]);
    [duplicate, missing, mismatch, math, pay].forEach((reason, j) => {
      const row = 28 + j;
      assert.equal(read('B' + row, 't'), reason);
      assert.equal(read('C' + row, 't'), cases.policy[j + 1]);
      assert.equal(read('J' + row, 'f'), `COUNTIF($I$10:$I$16,$B${row})`);
      assert.equal(read('J' + row, 'v'), '0');
    });
    const billed = cases.csv(batch, 'invoices').trim().split('\r\n').slice(1)
      .reduce((cents, line) => cents + Math.round(Number(line.split(',').at(-1)) * 100), 0);
    assert.equal(Number(read('H20', 'v')), billed / 100);
    assert.equal(read('H23', 'f'), 'SUM(J28:J32)');
    assert.equal(read('I23', 'f'), 'ROWS(I10:I16)-H23');
    assert.equal(read('I23', 'v'), '7');
    assert.match(read('H20', 'f') ?? '', /ROUND\(SUM\(H10:H16\),2\)/);
    assert.match(read('I20', 'f') ?? '', /I23=0.*ROUND\(SUMIF\(I10:I16,B32,H10:H16\),2\)/);
    assert.match(read('J20', 'f') ?? '', /ISNUMBER\(I20\),ROUND\(H20-I20,2\)/);
    assert.equal(read('I20', 'v'), 'Incomplete');
    assert.equal(read('J20', 'v'), 'Incomplete');
    assert.equal(read('J23', 'v'), 'Finish the decisions');
  }
});
