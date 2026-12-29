import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { examInventory } from '../../audit-exam-guidance';
import { buildCurriculumDesk } from './curriculum';

const { JSDOM } = createRequire(__filename)('jsdom');
const html = buildCurriculumDesk();
const openDesk = (): Document => new JSDOM(html, { runScripts: 'dangerously' }).window.document;

test('the reproducible staff desk embeds the dated audit without requiring external assets', () => {
  assert.equal(html, buildCurriculumDesk());
  const doc = openDesk();
  assert.equal(doc.querySelector('script[src], link[rel="stylesheet"], iframe, img'), null);
  assert.match(doc.querySelector('meta[http-equiv]')!.getAttribute('content')!, /default-src 'none'/);
  assert.equal(doc.querySelector<HTMLInputElement>('#day')!.value, '2026-12-28');
  const groups = Array.from(doc.querySelectorAll('#inventory dl > div'));
  const inventory = examInventory('2026-12-28', 'en');
  assert.deepEqual(groups.map(row => ({
    code: row.querySelector('dt')!.textContent,
    materials: Array.from(row.querySelectorAll('dd p'), p => p.textContent),
  })), inventory.results.map(row => ({
    code: row.code,
    materials: row.materials.map(label => label.replaceAll(' / ', ' · ')),
  })));
});

test('the embedded checker updates on appointment changes and clears stale guidance for an invalid date', () => {
  const doc = openDesk();
  const day = doc.querySelector<HTMLInputElement>('#day')!;
  function check(code: string, language: string, date: string) {
    doc.querySelector<HTMLSelectElement>('#code')!.value = code;
    doc.querySelector<HTMLSelectElement>('#lang')!.value = language;
    day.value = date;
    day.dispatchEvent(new doc.defaultView!.Event('input', { bubbles: true }));
    return doc.querySelector('#assessment h2')!.textContent!;
  }
  assert.match(check('CS0-003', 'en', '2026-12-21'), /^Listed/);
  assert.match(check('CS0-003', 'en', '2026-12-22'), /^Stop/);
  assert.match(check('CS0-003', 'es', '2026-12-22'), /^Listed/);
  assert.match(check('FC0-U71-CE', 'en', '2026-12-28'), /^Review/);
  assert.match(check('CS0-004', 'other', '2026-12-28'), /^Review/);
  assert.match(check('CS0-003', 'en', ''), /valid exam date/);
  assert.equal(doc.querySelector('#assessment a'), null);
});

test('the synthetic impact identifies both lessons and the print rationale is temporary plain text', () => {
  const doc = openDesk();
  const impact = doc.querySelector('#impact')!.textContent!;
  assert.match(impact, /Spreadsheet Detective and Payment desk/);
  assert.match(impact, /v1 → v2 · Unavailable/);
  const note = doc.querySelector<HTMLTextAreaElement>('#why')!;
  const printed = doc.querySelector('#notePrint')!;
  const window = doc.defaultView!;
  note.value = 'Keep <v1> until review.';
  window.dispatchEvent(new window.Event('beforeprint'));
  assert.equal(printed.textContent, note.value);
  assert.equal(printed.childElementCount, 0);
  window.dispatchEvent(new window.Event('afterprint'));
  assert.equal(printed.textContent, '');
  assert.equal(openDesk().querySelector<HTMLTextAreaElement>('#why')!.value, '');
});
