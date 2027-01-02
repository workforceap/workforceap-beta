/* global Comparison, Evidence, FieldCases, pathway */
const el = id => document.getElementById(id);
let selection = 0;
let summary;

function element(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

function render() {
  el('cards').replaceChildren();
  const confirmed = Boolean(summary && el('same').checked);
  el('print').disabled = !confirmed;
  if (!confirmed) {
    el('headline').textContent = summary ? 'Confirm the learner' : 'No files selected';
    el('observation').textContent = summary
      ? 'Check that these files belong together before viewing the report.'
      : 'Choose an independent check and follow-up to compare them. Guided practice is optional.';
    return;
  }
  const { rows, delta, reason } = summary;
  el('headline').textContent = delta === null ? 'Individual results' : 'Follow-up compared with the independent check';
  el('observation').textContent = reason || (delta === 0 ? 'The same number of decisions matched in both cases.'
    : Math.abs(delta) + (delta > 0 ? ' more' : ' fewer') + ' of seven decisions matched on the follow-up.');
  for (const row of rows) {
    const batch = FieldCases.list.find(item => item.id === row.caseId);
    const card = document.createElement('article');
    card.append(element('b', { guided: 'Guided practice', independent: 'Independent check', 'follow-up': 'Follow-up' }[row.caseId]),
      element('h3', batch.title), element('p', row.matched + ' of ' + row.total + ' decisions matched'));
    const dl = document.createElement('dl');
    for (const [label, value, highlight] of [
      ['Release total', row.amountCorrect ? 'Matched' : 'Different', !row.amountCorrect],
      ['Mistaken releases', row.unsafe, row.unsafe],
      ['Unnecessary holds', row.unnecessary],
      ['Wrong hold reasons', row.wrongReason],
      ['Hints used', row.hints],
      ['Outside help', row.help ? 'Reported' : 'Not reported'],
      ['Feedback in file', row.reviewed ? 'Yes' : 'No'],
    ]) {
      const line = document.createElement('div');
      if (highlight) line.className = 'miss';
      line.append(element('dt', label), element('dd', value));
      dl.append(line);
    }
    card.append(dl);
    el('cards').append(card);
  }
}

function clearReport() {
  selection++;
  summary = undefined;
  el('same').checked = false;
  el('same').disabled = true;
  el('files').value = '';
  el('error').textContent = '';
  render();
}

el('pathway').textContent = pathway.occupation + ' · Simulated cases · No credit or attendance';
el('choose').onclick = () => el('files').click();
el('files').onchange = async event => {
  const files = Array.from(event.target.files);
  if (!files.length) return;
  clearReport();
  const id = selection;
  try {
    if (files.length > 3 || files.some(file => file.size > 32768)) {
      throw new Error('Choose up to three review files of 32 KB or less each.');
    }
    const packets = await Promise.all(files.map(async file => Evidence.parse(await file.text())));
    if (id !== selection) return;
    summary = Comparison.summarize(packets);
    el('same').disabled = false;
    render();
    el('same').focus();
  } catch (error) {
    if (id === selection) el('error').textContent = error.message + ' No files were compared.';
  }
};
el('same').onchange = render;
el('clear').onclick = () => { clearReport(); el('choose').focus(); };
el('print').onclick = () => window.print();
window.addEventListener('pageshow', event => { if (event.persisted) clearReport(); });
clearReport();
