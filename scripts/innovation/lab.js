/* global pathway, scenarios, reportRows, dataset, readCents, grade, dollars, reviewSheet */
const byId = id => document.getElementById(id);
const form = byId('exercise');
const amount = byId('amount');
const scenario = byId('scenario');
const heading = document.querySelector('h1');
const feedback = byId('feedback');
const next = byId('next');
const hint = byId('hint');
const note = byId('note');
const outside = byId('outside');
const reset = byId('confirmReset');
const attempts = [];
let rows;
let tries;
let hints;
let checking;
let locked;

function download(name, type, contents) {
  const anchor = document.createElement('a');
  const url = URL.createObjectURL(new Blob([contents], { type }));
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function showStep(step) {
  document.querySelectorAll('.steps li').forEach((item, index) => {
    if (index === step) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  });
  form.hidden = step === 2;
  byId('handoff').hidden = !form.hidden;
  heading.textContent = ['Spreadsheet Detective', 'Independent check', 'Handoff'][step];
}

function drawReport(independent) {
  checking = independent;
  locked = false;
  tries = hints = 0;
  showStep(checking ? 1 : 0);
  const selected = scenarios[scenario.selectedIndex];
  rows = reportRows(selected, checking);
  byId('intro').textContent = checking
    ? 'Audit a fresh report without hints. Select the incorrect order and enter its corrected total. Your first answer goes on the review sheet.'
    : 'An AI assistant cleared this report. One total is off. Find the order and work out what the total should be.';
  byId('case').textContent = selected.title;
  byId('scenarioLabel').hidden = checking;
  scenario.disabled = checking;
  byId('choice').textContent = 'Choose an order in the report.';
  amount.value = '';
  amount.disabled = false;
  amount.setCustomValidity('');
  byId('check').hidden = false;
  byId('check').textContent = checking ? 'Submit first answer' : 'Check my answer';
  hint.hidden = next.hidden = true;
  feedback.textContent = '';
  byId('coach').textContent = checking ? '' : 'Hints unlock after your first attempt.';
  // Only fixed, synthetic order values enter this table.
  byId('rows').innerHTML = rows.map(row =>
    '<tr><th scope="row"><label><input type="radio" name="order" required value="' + row.id +
    '"> ' + row.id + '</label></th><td>' + row.qty + '</td><td>$' + dollars(row.cents) +
    '</td><td>$' + dollars(row.shown) + '</td></tr>').join('');
}

byId('rows').addEventListener('click', event => {
  const cell = event.target.closest('td, th');
  if (!locked && cell && !event.target.closest('label')) cell.parentElement.querySelector('input').click();
});
byId('rows').addEventListener('change', event => {
  byId('choice').textContent = 'Order ' + event.target.value;
});
amount.addEventListener('input', () => amount.setCustomValidity(''));
form.addEventListener('submit', event => {
  event.preventDefault();
  if (locked || form.hidden) return;
  const entered = readCents(amount.value);
  if (entered === null) {
    amount.setCustomValidity('Enter a dollar amount with up to two decimal places, such as 24.50.');
    amount.reportValidity();
    return;
  }
  const chosen = new FormData(form).get('order');
  const { discrepancy, expected, correct } = grade(rows, chosen, entered);
  tries++;
  scenario.disabled = true;
  feedback.dataset.right = String(correct);
  if (!correct && !checking) {
    feedback.textContent = chosen === discrepancy.id
      ? 'You found the right order. Recheck the corrected dollar amount.'
      : 'That order balances. Check another row.';
    if (!hints) byId('coach').textContent = '';
    hint.hidden = hints >= 3;
    if (hints < 3) hint.textContent = 'Request hint ' + (hints + 1) + ' of 3';
    return;
  }
  locked = true;
  attempts.push({ kind: checking ? 'Independent check' : 'Practice', scenario: scenarios[scenario.selectedIndex].title,
    rows, chosen, entered, correct, hints, tries });
  const delta = discrepancy.shown - expected;
  feedback.textContent = (correct ? 'Correct. ' : 'Needs revision. ') + 'Order ' + discrepancy.id + ': ' +
    discrepancy.qty + ' × $' + dollars(discrepancy.cents) + ' = $' + dollars(expected) +
    '. The report is $' + dollars(Math.abs(delta)) + (delta > 0 ? ' too high.' : ' too low.');
  byId('coach').textContent = checking ? 'First answer recorded for this sheet.' :
    hints ? 'Assisted practice · ' + hints + (hints === 1 ? ' hint' : ' hints') : 'Practice complete · No hints used';
  for (const input of form.querySelectorAll('input')) input.disabled = true;
  hint.hidden = byId('check').hidden = true;
  next.textContent = checking ? 'Write your handoff' : 'Try the independent check';
  next.hidden = false;
  next.focus();
});

hint.addEventListener('click', () => {
  if (checking || !tries || locked || hints === 3) return;
  const target = rows.find(row => row.qty * row.cents !== row.shown);
  const half = rows.indexOf(target) < 2 ? 'first' : 'last';
  const tips = [
    'Compare each total with quantity × unit price. Work down one row at a time.',
    'Look at the ' + half + ' two orders. For each, subtract quantity × unit price from the reported total.',
    'Check order ' + target.id + '. Multiply ' + target.qty + ' by $' + dollars(target.cents) +
      '. Enter the product, not the difference.',
  ];
  byId('coach').textContent = 'Hint ' + (hints + 1) + ' of 3 · ' + tips[hints++];
  hint.hidden = hints === 3;
  if (hints === 3) amount.focus();
  else hint.textContent = 'Request hint ' + (hints + 1) + ' of 3';
});

function summary(attempt) {
  const help = attempt.kind === 'Practice'
    ? (attempt.hints ? 'Assisted · Hints: ' + attempt.hints : 'No hints used')
    : (outside.checked ? 'Outside help reported' : 'No help reported');
  return attempt.kind + ' · ' + help + '. Order ' + attempt.chosen + ': $' +
    dollars(attempt.entered) + (attempt.correct ? ' matches.' : ' needs revision.');
}

next.addEventListener('click', () => {
  if (!checking) drawReport(true);
  else {
    showStep(2);
    byId('intro').textContent = 'Write a short message about the discrepancy. Download both attempts and your message for a counselor to review.';
    const row = rows.find(r => r.shown !== r.qty * r.cents);
    byId('prompt').textContent = '“Can I send the report now? Could this be a fee or a discount?” Order ' +
      row.id + ' shows ' + row.qty + ' × $' + dollars(row.cents) + ' billed at $' + dollars(row.shown) +
      '. Explain what you can prove, what still needs checking and who should act next.';
    byId('practiceSummary').textContent = summary(attempts[0]);
    byId('checkSummary').textContent = summary(attempts[1]);
    note.value = '';
    note.setCustomValidity('');
  }
  heading.focus();
});
outside.addEventListener('change', () => {
  byId('checkSummary').textContent = summary(attempts[1]);
  byId('receipt').textContent = 'Download to include your latest changes.';
});
note.addEventListener('input', () => {
  note.setCustomValidity('');
  byId('receipt').textContent = 'Only your downloaded copy keeps this work.';
});
byId('download').addEventListener('click', () => {
  if (!note.value.trim()) {
    note.setCustomValidity('Write a message for your colleague first.');
    note.reportValidity();
    return;
  }
  const sheet = reviewSheet({ ...pathway, attempts, note: note.value.trim(), outsideHelp: outside.checked });
  download('spreadsheet-detective-review.html', 'text/html;charset=utf-8', sheet);
  byId('receipt').textContent = 'Open spreadsheet-detective-review.html to type feedback, then print or save as PDF. Nothing was sent.';
});
byId('csv').addEventListener('click', () => {
  download('orders-' + rows[0].id + '.csv', 'text/csv;charset=utf-8', dataset(rows));
});
byId('reset').addEventListener('click', () => {
  if (attempts.length || tries || amount.value || form.querySelector('input:checked')) reset.showModal();
  else start();
});
byId('cancel').addEventListener('click', () => reset.close());
byId('clear').addEventListener('click', () => {
  reset.close();
  start();
  heading.focus();
});
function start() {
  attempts.length = 0;
  note.value = '';
  outside.checked = false;
  byId('receipt').textContent = 'Open the downloaded file to type feedback and print or save as PDF.';
  for (const id of ['prompt', 'practiceSummary', 'checkSummary']) byId(id).textContent = '';
  scenario.selectedIndex = 0;
  drawReport(false);
}
byId('course').textContent = pathway.course;
byId('occupation').textContent = pathway.occupation;
for (const item of scenarios) scenario.add(new Option(item.title));
scenario.addEventListener('change', () => drawReport(false));
window.addEventListener('pageshow', event => { if (event.persisted) start(); });
start();
