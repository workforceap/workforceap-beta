/* global Evidence, FieldCases, Repair */
// The public document deliberately has a smaller set of fields than the review exchange.
function portfolioHTML(packet, correction) {
  const checked = Evidence.check(packet);
  if (!checked.review || !checked.revision) throw new Error('Complete the review and revise the memo before exporting.');
  const { caseId, first, revision } = checked;
  if (revision.replace(/\s+/g, ' ') === checked.memo.replace(/\s+/g, ' ')) {
    throw new Error('Revise the original memo before exporting.');
  }
  const repair = Repair.check(checked, correction);
  if (!repair.ready) throw new Error('Correct all invoice decisions and the release amount before exporting.');
  const score = Evidence.score(checked);
  const batch = FieldCases.list.find(item => item.id === caseId);
  const findings = new Map(FieldCases.audit(batch).rows.map(row => [row.id, row]));

  // All variable content goes in text nodes. Never embed a copy of the packet.
  const text = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const money = cents => '$' + Math.floor(cents / 100).toLocaleString('en-US') + '.' + String(cents % 100).padStart(2, '0');
  const decision = code => code === 'pay' ? 'Release' : 'Hold · ' + FieldCases.reasons[code];
  const rows = batch.invoices.map(bill => {
    const { reason, explanation } = findings.get(bill.id);
    const choice = first.choices[bill.id];
    const earlier = choice === reason ? '' : '<span class="miss">First: ' + text(decision(choice)) + '</span>';
    return `<li>
      <div><b>${text(bill.id)} · ${text(bill.vendor)}</b> <span>${text(bill.invoice)} / ${text(bill.po)}</span></div>
      <div class="amount">${money(bill.total)}</div>
      <div><b>${text(decision(reason))}</b> ${earlier}</div>
      <div class="basis">${text(explanation)}</div>
    </li>`;
  }).join('');
  const difference = first.payable - score.expected;
  const comparison = score.amountCorrect ? 'matched' :
    money(Math.abs(difference)) + (difference > 0 ? ' above' : ' below');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Invoice reconciliation · Management Analyst | WorkforceAP</title>
<style>
  *{box-sizing:border-box}
  body{--ink:#1a1a1a;--muted:#595959;--accent:#ad2c4d;--rule:#ded9d6;
    max-width:68rem;margin:2rem auto;padding:0 1.25rem;font:16px/1.45 Inter,"Segoe UI",sans-serif;
    color:var(--ink);background:white;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
  header,footer{color:var(--muted);display:flex;gap:.3em 1.25em;justify-content:space-between;flex-wrap:wrap}
  header{border-bottom:2px solid var(--accent);padding-bottom:.6em}
  header b,.miss,dl div:nth-child(2) dd{color:var(--accent)}
  h1,h2,dd,p{margin:0}
  h1{font-size:clamp(1.8em,4vw,2.5em);line-height:1.1;letter-spacing:-.04em;margin:.6em 0 .15em}
  h2{font-size:1.25em;letter-spacing:-.02em;margin:1.05em 0 .25em;break-after:avoid}
  dl{display:flex;gap:1em 3em;flex-wrap:wrap;margin:1em 0 .45em}
  dt,footer,li span,.context{color:var(--muted)}
  dd{font-weight:700;font-size:1.65em;letter-spacing:-.03em}
  .memo{white-space:pre-wrap;padding-left:1em;border-left:3px solid var(--accent)}
  .columns,li{display:grid;grid-template-columns:1.2fr .65fr 1.2fr 2.25fr;gap:1em}
  .columns{font-weight:650;margin-top:.9em;border-bottom:1px solid var(--ink);padding-bottom:.45em;break-after:avoid}
  ul{padding:0;margin:0;list-style:none}
  li{border-bottom:1px solid var(--rule);padding:.75em 0;break-inside:avoid}
  li span{display:block}
  .amount{text-align:right;white-space:nowrap}
  footer{padding-top:1em;break-inside:avoid}
  @media screen and (max-width:54rem){
    body{margin-top:1em;padding:0 1em}
    dl{display:block}
    dl div{display:flex;justify-content:space-between;align-items:baseline;gap:.5em}
    dd{font-size:1.22em}
    .columns{display:none}
    li{grid-template-columns:minmax(0,1fr) auto;gap:.3em .6em}
    li div:nth-child(n+3){grid-column:1/-1}
    .miss{display:inline;margin-left:.5em}
  }
  @page{size:letter;margin:.45in}
  @media print{
    body{margin:0;padding:0;font:9.5pt/1.24 "Segoe UI",sans-serif}
    h1{font-size:20pt;margin-top:.4em}
    h2{margin-top:.85em}
    dl{margin-top:.65em}
    dd{font-size:1.4em}
    .columns,li{gap:.7em}
    li{padding:.4em 0}
    footer{font-size:9pt}
  }
</style></head>
<body>
<header><b>WorkforceAP</b><span>Management Analyst · Work sample</span></header>
<main>
<h1>Invoice reconciliation</h1>
<p class="context">${text(batch.title)} · Simulated batch dated ${text(batch.period)}</p>
<dl>
  <div><dt>Submitted bills</dt><dd>${money(score.billed)}</dd></div>
  <div><dt>Release after checks</dt><dd>${money(score.expected)}</dd></div>
  <div><dt>Hold for review</dt><dd>${money(score.held)}</dd></div>
</dl>
<p>First pass: ${money(first.payable)} to release (${comparison} the reconciled amount).
  ${score.matched} of ${score.total} decisions matched the register checks.</p>
<p><b>Revised:</b> ${repair.changed.length} ${repair.changed.length === 1 ? 'decision' : 'decisions'} changed.
  All ${repair.matched} decisions and the release amount were checked after feedback, not independently.</p>
<h2>Revised memo to the manager</h2>
<p class="memo" dir="auto">${text(revision)}</p>
<h2 id="register">Invoice register</h2>
<p>Earlier decisions appear where they differed from the checked revision.</p>
<div class="columns" aria-hidden="true"><span>Vendor and records</span><span class="amount">Billed</span><span>Checked revision</span><span>Basis</span></div>
<ul role="list" aria-labelledby="register">${rows}</ul>
</main>
<footer>
  <span>Guided hints used: ${first.hints} · Outside help: ${first.help ? 'reported' : 'none reported'}</span>
  <span>Synthetic training exercise · Not a credential or verified assessment.</span>
</footer>
</body></html>`;
}
