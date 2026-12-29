const get = id => document.getElementById(id);
const names = new Intl.DisplayNames('en', { type: 'language' });
const dateLabel = date => new Date(date + 'T00:00:00Z').toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'UTC' });
function item(tag, text = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

get('asOf').textContent = dateLabel(desk.date);
get('day').value = desk.date;
get('occupation').textContent = desk.occupation;
for (const exam of exams) get('code').add(new Option(exam.code + ' · ' + exam.title, exam.code));
// Also screen names or variants mentioned in the source that have no confirmed registry entry.
const itf = checkExam('ITF+', desk.language, desk.date);
const mentions = [...desk.references.map(row => row.code), itf.code, ...exams.flatMap(e => examReferences(e.review || ''))];
for (const code of new Set(mentions)) {
  if (!exams.some(e => e.code === code)) get('code').add(new Option(code + ' · Confirm version', code));
}
for (const lang of new Set([desk.language, ...exams.flatMap(e => Object.keys(e.stopOn))])) {
  get('lang').add(new Option(names.of(lang), lang));
}
get('lang').add(new Option('Other / not sure', 'other'));

function evaluateExam() {
  const box = get('assessment');
  box.replaceChildren();
  const day = get('day');
  if (!day.value || !day.validity.valid) {
    box.append(item('h2', 'Enter a valid exam date'));
    return;
  }
  const language = get('lang');
  const result = checkExam(get('code').value, language.value === 'other' ? 'und' : language.value, day.value);
  const { status, code, reason, stopOn, exam, reviewSource } = result;
  const labels = { stop: 'Stop · do not recommend', listed: 'Listed · confirm with vendor', review: 'Review before advising' };
  box.append(item('strong', code + ' · ' + language.selectedOptions[0].text + ' · ' + day.value),
    item('h2', labels[status]), item('p', reason));
  if (stopOn) box.append(item('p', 'Hold guidance from ' + stopOn + '.'));
  if (exam?.review) box.append(item('p', exam.review));
  const matches = desk.references.find(row => row.code === code)?.materials.length;
  box.append(item('p', matches ? matches + ' references in scanned materials.' : 'No exact reference in the scan. Check generic descriptions separately.'));
  const sources = exam?.sources || (reviewSource ? [reviewSource] : []);
  for (const [i, url] of sources.entries()) {
    const a = item('a', i ? 'Additional source' : 'Vendor evidence');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    box.append(a, item('br'));
  }
}
get('examForm').oninput = evaluateExam;
get('examForm').onsubmit = event => event.preventDefault();
evaluateExam();

const list = item('dl');
for (const row of desk.references) {
  const group = item('div'), body = item('dd');
  for (const source of row.materials) body.append(item('p', source.replaceAll(' / ', ' · ')));
  group.append(item('dt', row.code), body);
  list.append(group);
}
get('inventory').append(list);
const cysa = desk.references.some(row => /^(CYSA\+|CS0-)/.test(row.code));
get('scope').textContent = desk.listings + ' public listings and ' + desk.portal + ' portal programs scanned. ' +
  (cysa ? 'Check CySA+ references in the inventory.' : 'No CySA+ reference surfaced.') +
  ' The scan cannot see private provider content, bookings or purchased vouchers.';
get('conflict').textContent = desk.courseNumber
  ? 'Course ' + desk.courseNumber + ' names Tech+ in the title and ITF+ in the description. Ask the syllabus owner for the approved exam variant and wording.'
  : 'Review the current syllabus wording and confirm the exact exam variant with the program owner.';
get('listing').href = 'https://www.workforceap.org/programs/' + desk.program;
if (itf.reviewSource) get('transition').href = itf.reviewSource;
else get('transition').hidden = true;

const security = checkExam('SY0-701', desk.language, desk.date);
get('security').textContent =
  (security.stopOn ? 'Hold new English ' + security.code + ' guidance from ' + dateLabel(security.stopOn) + '. ' : '') +
  (security.exam?.review || 'Confirm the current version with the vendor.') + ' Never reassign an earned credential.';
const aws = checkExam('AIF-C01', desk.language, desk.date);
const holds = Object.entries(aws.exam?.stopOn || {}).filter(([, date]) => date)
  .map(([lang, date]) => names.of(lang) + ' from ' + dateLabel(date));
get('aws').textContent = 'Check appointment language. ' +
  (holds.length ? 'Hold ' + aws.code + ' guidance in ' + holds.join(' and ') + '. ' : '') +
  'The English title alone does not settle eligibility.';

const impact = desk.impact;
get('catalogSummary').textContent = impact.added + ' baseline additions, ' + impact.modified + ' modification and ' +
  impact.removed + ' removal from a complete snapshot. The spreadsheet course remains flagged for review.';
const titles = { 'spreadsheet-detective': 'Spreadsheet Detective', 'payment-desk': 'Payment desk' };
get('impact').append(item('h3', impact.title),
  item('p', 'Module ' + impact.before + ' → ' + impact.after + ' · ' +
    (impact.available ? 'Available' : 'Unavailable') + ' · Mapping ' + impact.version),
  item('b', 'Activities: ' + impact.lessons.map(id => titles[id] || id).join(' and ')),
  item('p', 'Skill links: ' + impact.skills.map(id => id.replaceAll('-', ' ')).join(', ') + '.'));

get('print').onclick = () => window.print();
window.addEventListener('beforeprint', () => { get('notePrint').textContent = get('why').value; });
window.addEventListener('afterprint', () => { get('notePrint').textContent = ''; });
