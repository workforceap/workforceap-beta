/* global FieldCases, Evidence, Repair, portfolioHTML, pathway */
const el = id => document.getElementById(id);
const money = value => (value / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const { list, reasons, policy } = FieldCases;
const panels = ['desk', 'briefing', 'results', 'sample'];
const views = ['exchange', 'rating', 'return', 'rework'];
let batch;
let packet;
let correction;
let decisions;
let active;
let hints;
let dirty;
let pendingAction;
let loadId = 0;

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}
function row(parent, label, ...values) {
  const tr = document.createElement('tr');
  const heading = element('th', label);
  heading.scope = 'row';
  tr.append(heading, ...values.map(value => element('td', value)));
  parent.append(tr);
  return tr;
}
function showStage(index, title, intro, focus = true) {
  panels.forEach((id, i) => { el(id).hidden = index !== i; });
  document.querySelectorAll('.steps li').forEach((li, i) => {
    if (index === i) li.setAttribute('aria-current', 'step');
    else li.removeAttribute('aria-current');
  });
  el('mode').hidden = index !== 0;
  el('title').textContent = title;
  el('intro').textContent = intro;
  el('fileStatus').textContent = '';
  el('downloadNote').textContent = '';
  el('exportStatus').textContent = '';
  if (focus) el('title').focus();
}
function download(name, type, data) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([data], { type }));
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
function change(action, message, confirm = dirty) {
  if (!confirm) return action();
  pendingAction = action;
  el('question').textContent = message;
  el('confirm').showModal();
}
el('discard').onclick = () => {
  const action = pendingAction;
  pendingAction = null;
  el('confirm').close();
  action();
};
el('cancel').onclick = () => el('confirm').close();
el('confirm').oncancel = () => { pendingAction = null; };
el('reset').onclick = () => change(() => begin(batch), 'This clears your work in this session. Downloaded files are not deleted.');
el('batch').onchange = event => {
  const requested = list[event.target.selectedIndex];
  event.target.value = batch.id;
  change(() => begin(requested), 'Switching cases clears this attempt. Your downloads are kept.');
};
for (const [index, item] of list.entries()) {
  const mode = ['Practice', 'Independent', 'Follow-up'][index];
  el('batch').add(new Option(mode + ' · ' + item.title, item.id));
}
for (const line of policy) el('policyText').append(element('li', line));
el('policyBtn').onclick = el('rules').onclick = () => el('policy').showModal();
el('closeRules').onclick = () => el('policy').close();
el('ordersCsv').onclick = () => download(batch.id + '-orders.csv', 'text/csv;charset=utf-8', FieldCases.csv(batch, 'orders'));
el('billsCsv').onclick = () => download(batch.id + '-invoices.csv', 'text/csv;charset=utf-8', FieldCases.csv(batch, 'invoices'));
el('pathway').textContent = pathway.occupation;
el('course').textContent = pathway.course + ' · ' + pathway.version;
el('choice').add(new Option('Choose a decision', ''));
for (const [key, label] of Object.entries(reasons)) {
  el('choice').add(new Option(key === 'pay' ? label : 'Hold · ' + label, key));
}

function clearSession() {
  loadId++;
  packet = null;
  correction = null;
  el('repairs').replaceChildren();
  el('repairStatus').textContent = '';
  el('recheckIntro').textContent = '';
  decisions = {};
  hints = 0;
  dirty = false;
  for (const form of document.forms) form.reset();
  for (const input of document.querySelectorAll('textarea, input')) input.setCustomValidity('');
  for (const id of ['memo', 'reply', 'feedback', 'revision', 'amount']) {
    el(id).value = '';
  }
  el('help').checked = false;
  el('preview').removeAttribute('srcdoc');
  el('memo').readOnly = false;
  el('follow').hidden = true;
  el('reply').required = false;
  el('send').textContent = 'Show manager’s reply';
  el('register').open = false;
  for (const id of ['advice', 'comments', 'thread', 'draftRows', 'findings', 'score', 'totals', 'proposed',
    'assistance', 'manager', 'update', 'orders', 'progress', 'status']) el(id).replaceChildren();
  el('bills').tBodies[0].replaceChildren();
}
function begin(item, focus = true) {
  clearSession();
  batch = item;
  const guided = batch.id === 'guided';
  el('batch').value = item.id;
  showStage(0, batch.title, 'Review seven invoices for a training center. Decide what to release and what to hold, then brief finance.' +
    (guided ? '' : ' This case has no hints.'), focus);
  el('period').textContent = 'Simulated · ' + batch.period;
  el('coaching').hidden = !guided;
  el('hint').textContent = 'Get a hint';
  el('hint').disabled = true;
  el('hintIntro').textContent = 'Hints unlock after your first decision.';
  for (const po of batch.orders) {
    const tr = row(el('orders'), po.po, po.vendor, po.qty, money(po.unit));
    tr.cells[2].className = tr.cells[3].className = 'num';
  }
  inspect(0, false);
}
function register() {
  const body = el('bills').tBodies[0];
  body.replaceChildren();
  el('progress').textContent = Object.keys(decisions).length + ' of 7 decided · Select a row to compare it with its order.';
  for (const [i, invoice] of batch.invoices.entries()) {
    const reason = decisions[invoice.id];
    const tr = row(body, '', invoice.vendor, money(invoice.total), reason ? reasons[reason] : 'Open');
    tr.cells[1].append(element('small', invoice.invoice));
    tr.cells[2].className = 'num';
    const select = element('button', invoice.id);
    select.type = 'button';
    select.setAttribute('aria-label', 'Inspect ' + invoice.id + ', ' + invoice.vendor);
    if (active === i) {
      tr.className = 'current';
      select.setAttribute('aria-current', 'true');
    }
    tr.cells[0].append(select);
    tr.onclick = () => {
      if (active === i) return el('active').focus();
      const current = batch.invoices[active];
      if (current && el('choice').value !== (decisions[current.id] || '')) {
        change(() => inspect(i), 'This decision has not been saved yet. Switch rows and discard the unsaved choice?', true);
      } else inspect(i);
    };
  }
}
function inspect(index, focus = true) {
  active = index;
  register();
  const invoice = batch.invoices[index];
  el('line').hidden = !invoice;
  el('total').hidden = Boolean(invoice);
  if (!invoice) {
    el('totalTitle').focus();
    return;
  }
  const po = batch.orders.find(order => order.po === invoice.po);
  el('active').textContent = invoice.id + ' · ' + invoice.vendor;
  el('ref').textContent = invoice.invoice + '  /  ' + invoice.po;
  const body = el('compare').tBodies[0];
  body.replaceChildren();
  row(body, 'Vendor', invoice.vendor, po ? po.vendor : 'Not found');
  row(body, 'Quantity', invoice.qty, po ? po.qty : '—');
  row(body, 'Unit price', money(invoice.unit), po ? money(po.unit) : '—');
  el('price').textContent = money(invoice.total);
  el('choice').value = decisions[invoice.id] || '';
  el('save').textContent = Object.keys(decisions).length + (decisions[invoice.id] ? 0 : 1) === 7 ?
    'Save & total' : 'Save & continue';
  el('status').textContent = decisions[invoice.id] ? 'Saved: ' + reasons[decisions[invoice.id]] : '';
  if (focus) el('active').focus();
}
el('choice').onchange = () => {
  dirty = true;
  el('status').textContent = 'Save to record this choice.';
};
el('line').onsubmit = event => {
  event.preventDefault();
  dirty = true;
  decisions[batch.invoices[active].id] = el('choice').value;
  if (hints === 0 && batch.id === 'guided') {
    el('hint').disabled = false;
    el('hintIntro').textContent = 'Hints used will be noted on your work sample.';
  }
  inspect(batch.invoices.findIndex(invoice => !decisions[invoice.id]));
};
el('backLedger').onclick = () => el('bills').querySelector('button').focus();
el('hint').onclick = () => {
  if (batch.id !== 'guided' || hints >= 3 || !Object.keys(decisions).length) return;
  const tips = [
    'Compare the vendor and invoice number together. A number can appear at two different vendors.',
    'Read from the top. For repeat bills, keep the first occurrence for review and hold the later one. Check the register before doing the math.',
    'Compare G01 with G05, then G03. Check the rate on G02 and multiply the quantity and price on G06. Add only the released bills.',
  ];
  hints++;
  el('advice').textContent = 'Hint ' + hints + ' of 3 · ' + tips[hints - 1];
  el('hint').disabled = hints === 3;
  el('hint').textContent = hints === 3 ? 'All hints used' : 'Next hint';
};

function clearValidity(event) { event.target.setCustomValidity(''); }
for (const field of document.querySelectorAll('textarea, #amount, #revisedAmount')) field.oninput = clearValidity;

function written(id) {
  const field = el(id);
  if (!field.value.trim()) {
    field.setCustomValidity('Add a response before continuing.');
    field.reportValidity();
  }
  return field.value.trim();
}
function readAmount(field) {
  const match = /^\$?([0-9]{1,6}|[0-9]{1,3},[0-9]{3})(?:\.([0-9]{1,2}))?$/.exec(field.value.trim());
  if (!match) {
    field.setCustomValidity('Enter a dollar amount, such as 123.45.');
    field.reportValidity();
    return null;
  }
  return Number(match[1].replace(',', '')) * 100 + Number((match[2] || '').padEnd(2, '0'));
}
el('total').onsubmit = event => {
  event.preventDefault();
  const payable = readAmount(el('amount'));
  if (payable === null) return;
  const first = { choices: { ...decisions }, payable, hints, help: el('help').checked };
  packet = { v: 1, caseId: batch.id, first, memo: '', reply: '', review: null, revision: null };
  showStage(1, 'Brief the manager', 'Use the rows you checked to explain your decision. This simulated exchange stays on your device. Use fictional details only.');
  el('manager').textContent = batch.manager;
  el('proposed').textContent = 'You proposed releasing ' + money(payable) + '.';
  for (const invoice of batch.invoices) {
    const entry = element('div', '', 'mini');
    entry.append(element('b', invoice.id + ' · ' + invoice.vendor + ' · ' + money(invoice.total)),
      element('p', invoice.invoice + ' / ' + invoice.po + ' · ' + invoice.qty + ' × ' + money(invoice.unit) +
        ' · ' + reasons[first.choices[invoice.id]]));
    el('draftRows').append(entry);
  }
};
el('messages').onsubmit = event => {
  event.preventDefault();
  if (!packet.memo) {
    packet.memo = written('memo');
    if (!packet.memo) return;
    el('memo').readOnly = true;
    el('update').textContent = batch.update;
    el('follow').hidden = false;
    el('reply').required = true;
    el('send').textContent = 'Finish briefing';
    el('updateTitle').focus();
    return;
  }
  const reply = written('reply');
  if (!reply) return;
  packet = Evidence.check({ ...packet, reply });
  results('exchange');
};

function results(view) {
  const titles = {
    exchange: ['Check your work', 'Compare your decisions with the payment rules. Choose how to get human feedback.'],
    rating: ['Review the work', 'Read the original conversation and ledger before giving feedback. Ratings describe this attempt only.'],
    return: ['Return the review', 'The original decisions are preserved alongside the feedback.'],
    rework: ['Respond to feedback', 'Check your decisions, recalculate the release amount and revise the memo. Your first attempt stays on the record.'],
  };
  showStage(2, ...titles[view]);
  for (const id of views) el(id).hidden = id !== view;
  const { first, memo, reply, review } = packet;
  const score = Evidence.score(packet);
  el('score').textContent = score.matched + ' of ' + score.total + ' decisions matched · ' +
    (score.amountCorrect ? 'Release amount matched' : 'Recheck release amount');
  el('totals').textContent = batch.title + ' · Billed ' + money(score.billed) + '. You proposed ' + money(first.payable) +
    '. After reconciliation: release ' + money(score.expected) + ' and hold ' + money(score.held) + '.';
  el('assistance').textContent = 'Hints used: ' + first.hints + ' · Outside help: ' +
    (first.help ? 'reported' : 'none reported') + ' · Case: ' + packet.caseId;
  const findings = el('findings');
  findings.replaceChildren();
  for (const [i, result] of FieldCases.audit(batch).rows.entries()) {
    const invoice = batch.invoices[i];
    const choice = first.choices[result.id];
    const match = choice === result.reason;
    const item = document.createElement('li');
    item.append(element('b', invoice.id + ' · ' + invoice.invoice + ' · ' + invoice.vendor + ' · ' + money(invoice.total)),
      element('p', 'Your choice: ' + reasons[choice] + (match ? ' · Matched' : ' → ' + reasons[result.reason]), match ? '' : 'miss'),
      element('p', result.explanation, 'caption'));
    findings.append(item);
  }
  const thread = el('thread');
  thread.replaceChildren();
  for (const [label, text] of [['Manager', batch.manager], ['Recommendation', memo], ['Update', batch.update], ['Response', reply]]) {
    thread.append(element('h3', label), element('p', text));
  }
  el('transcript').open = view !== 'exchange';
  el('audit').open = view === 'exchange';
  el('comments').replaceChildren();
  el('reviewed').hidden = !review;
  if (view === 'rework') renderCorrections();
  if (review) {
    const summary = el('comments');
    Evidence.rubric.forEach((item, i) => {
      summary.append(element('b', item.title + ' · ' + review.ratings[i] + '/2'), element('p', item.levels[review.ratings[i]]));
    });
    summary.append(element('blockquote', review.feedback));
    el('revision').value = packet.revision || '';
  }
}

function savePrivate(kind) {
  // A copy of the review file must not silently pick up a later portfolio edit.
  const data = JSON.stringify(Evidence.check({ ...packet, revision: null }), null, 2);
  download(batch.id + '-' + kind + '.json', 'application/json', data);
  el('downloadNote').textContent = 'Private file prepared. Share it only with the intended reviewer or learner.';
}
el('saveDraft').onclick = el('recoverDraft').onclick = () => savePrivate('review');
el('sendBack').onclick = el('recoverFeedback').onclick = () => savePrivate('feedback');
el('sameDevice').onclick = () => results('rating');
el('sameLearner').onclick = () => results('rework');
function showEvidence() {
  el('audit').open = el('transcript').open = true;
}
window.addEventListener('beforeprint', showEvidence);
el('print').onclick = () => {
  showEvidence();
  window.print();
};
Evidence.rubric.forEach(({ title, levels }, i) => {
  const group = document.createElement('fieldset');
  group.append(element('legend', title));
  levels.forEach((text, value) => {
    const label = element('label', '', 'level');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'r' + i;
    input.value = String(value);
    input.required = true;
    label.append(input, element('span', value + ' · ' + text));
    group.append(label);
  });
  el('rubric').append(group);
});
el('rating').onsubmit = event => {
  event.preventDefault();
  const feedback = written('feedback');
  if (!feedback) return;
  const form = new FormData(event.target);
  const ratings = Evidence.rubric.map((_, i) => Number(form.get('r' + i)));
  packet = Evidence.check({ ...packet, review: { ratings, feedback } });
  results('return');
};
// Only reopen missed rows. Seed them from the submission, never from the answer key.
function renderCorrections() {
  const rows = FieldCases.audit(batch).rows;
  const missed = rows.filter(row => packet.first.choices[row.id] !== row.reason);
  const form = el('repairs');
  form.replaceChildren();
  el('recheckIntro').textContent = missed.length
    ? 'Revisit ' + missed.map(row => row.id).join(', ') + '. Compare the original choices below with the invoice evidence.'
    : 'All seven decisions matched. Confirm the release total before revising the memo.';
  for (const { id } of missed) {
    const bill = batch.invoices.find(item => item.id === id);
    const label = element('label', id + ' · ' + bill.vendor + ' · ' + money(bill.total));
    const value = packet.first.choices[id];
    const select = el('choice').cloneNode(true);
    select.id = 'fix-' + id;
    select.name = id;
    select.value = correction ? correction.choices[id] : value;
    label.htmlFor = select.id;
    label.append(element('small', bill.invoice + ' / ' + bill.po + ' · First: ' + reasons[value]));
    form.append(label, select);
  }
  el('revisedAmount').value = correction ? (correction.payable / 100).toFixed(2) : '';
  el('repairStatus').textContent = '';
}
el('rework').oninput = event => {
  if (event.target.id !== 'revision') el('repairStatus').textContent = '';
};
function checkCorrections() {
  const choices = { ...packet.first.choices };
  for (const select of el('repairs').querySelectorAll('select')) {
    if (!select.reportValidity()) return false;
    choices[select.name] = select.value;
  }
  const payable = readAmount(el('revisedAmount'));
  if (payable === null) return false;
  const result = Repair.check(packet, { choices, payable });
  const status = el('repairStatus');
  status.classList.toggle('miss', !result.ready);
  if (!result.ready) {
    const messages = [];
    if (result.remaining.length) messages.push('Recheck ' + result.remaining.join(', ') + '.');
    messages.push(result.amountCorrect ? 'The amount matches, but the invoice decisions still differ.'
      : 'Recalculate the release amount using only approved invoices.');
    status.textContent = messages.join(' ');
    status.focus();
    return false;
  }
  correction = { choices, payable };
  status.textContent = 'All seven decisions and ' + money(payable) + ' match after review.';
  return true;
}
el('checkRepairs').onclick = checkCorrections;
function preview() {
  showStage(3, 'Your work sample', 'Only the revised memo, invoice evidence, first decisions and help used appear here. Check the preview for personal details before sharing.');
  el('preview').srcdoc = portfolioHTML(packet, correction);
  const next = list[(list.indexOf(batch) + 1) % list.length];
  el('nextCase').textContent = 'Next case: ' + next.title;
  el('nextCase').onclick = () => change(() => begin(next), 'Download your work sample before continuing. The next case clears this session.');
}
el('rework').onsubmit = event => {
  event.preventDefault();
  if (!checkCorrections()) return;
  const revision = written('revision');
  if (!revision) return;
  if (revision.replace(/\s+/g, ' ') === packet.memo.replace(/\s+/g, ' ')) {
    el('revision').setCustomValidity('Apply feedback to change the original memo before continuing.');
    el('revision').reportValidity();
    return;
  }
  packet = Evidence.check({ ...packet, revision });
  preview();
};
el('edit').onclick = () => {
  el('preview').removeAttribute('srcdoc');
  results('rework');
};
el('export').onclick = () => {
  download(batch.id + '-work-sample.html', 'text/html;charset=utf-8', portfolioHTML(packet, correction));
  el('exportStatus').textContent = 'Open the downloaded HTML to print or save as PDF. Review files are separate.';
};

el('open').onclick = () => el('file').click();
el('file').onchange = async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const id = ++loadId;
  try {
    if (file.size > 32768) throw new Error('Choose a review file of 32 KB or less.');
    const loaded = Evidence.parse(await file.text());
    if (id !== loadId) return;
    const item = list.find(entry => entry.id === loaded.caseId);
    const role = loaded.review ? 'learner revision' : 'counselor review';
    change(() => {
      clearSession();
      packet = loaded;
      dirty = true;
      batch = item;
      el('batch').value = batch.id;
      results(loaded.review ? 'rework' : 'rating');
    }, 'Open ' + item.title + ' for ' + role + '? This replaces the current session. File contents are not authenticated.', true);
  } catch (error) {
    if (id !== loadId) return;
    el('fileStatus').textContent = error.message + ' Your current work was kept.';
    el('fileStatus').focus();
  }
};
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  pendingAction = null;
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  begin(list[0]);
});
begin(list[0], false);
