// Bundled into the offline lab as a classic script. The exported sheet itself needs no JavaScript.
function reviewSheet(report) {
  // Values are inserted only into text nodes. This includes the free-text handoff.
  const text = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const usd = cents => {
    const magnitude = Math.abs(cents);
    const dollars = Math.floor(magnitude / 100).toLocaleString('en-US');
    return (cents < 0 ? '−' : '') + '$' + dollars + '.' + String(magnitude % 100).padStart(2, '0');
  };

  function evidence(attempt) {
    const check = attempt.kind === 'Independent check';
    const outside = check && report.outsideHelp;
    const assistance = [
      outside ? 'Outside help reported' : '',
      attempt.hints ? text(attempt.hints) + (attempt.hints === 1 ? ' hint' : ' hints') : '',
    ].filter(Boolean).join(' · ');
    const rows = attempt.rows.map(row => {
      const expected = row.qty * row.cents;
      const delta = row.shown - expected;
      return `<tr>
        <th scope="row">${text(row.id)}${row.id === attempt.chosen ? ' (selected)' : ''}</th>
        <td>${text(row.qty)}</td><td>${usd(row.cents)}</td><td>${usd(row.shown)}</td>
        <td>${usd(expected)}</td><td>${delta ? '<strong>' + (delta > 0 ? '+' : '') + usd(delta) + '</strong>' : usd(0)}</td>
      </tr>`;
    }).join('');
    return `<section>
      <h2>${text(attempt.kind)} · ${text(attempt.scenario)}</h2>
      <p>${assistance ? 'Assisted · ' + assistance : check ? 'No help reported' : 'No hints used'}
      · ${check ? 'First answer' : text(attempt.tries) + (attempt.tries === 1 ? ' try' : ' tries')}
      · Entered ${usd(attempt.entered)} for ${text(attempt.chosen)} · ${attempt.correct ? 'Correction matches' : 'Correction needs revision'}</p>
      <div class="data" tabindex="0" role="region" aria-label="${check ? 'Check' : 'Practice'} calculations">
        <table><thead><tr><th scope="col">Row</th><th scope="col">Qty</th><th scope="col">Unit price</th>
        <th scope="col">Reported</th><th scope="col">Expected</th><th scope="col">Difference</th></tr></thead>
        <tbody>${rows}</tbody></table>
      </div>
    </section>`;
  }

  const prompts = [
    'Evidence · Which calculation supports or challenges the message?',
    'Uncertainty · What still needs to be verified, and how?',
    'Next action · Who should do what before release, and by when?',
  ];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Spreadsheet Detective · Counselor review | WorkforceAP</title>
<style>
  *{box-sizing:border-box}
  body{max-width:54rem;margin:2rem auto;padding:0 1rem;font:16px/1.45 Inter,"Segoe UI",sans-serif;color:#1a1a1a;background:white;overflow-wrap:anywhere}
  header{border-bottom:2px solid #ad2c4d;padding-bottom:.6em}
  strong{color:#ad2c4d}
  h1,h2,p{margin:0}
  h1{font-size:1.65em;letter-spacing:-.03em}
  h2{font-size:1.15em;margin:.85em 0 .15em;break-after:avoid}
  .data{overflow:auto}
  table{width:100%;border-collapse:collapse;white-space:nowrap;font-variant-numeric:tabular-nums;margin-top:.35em}
  td,th{text-align:right;padding:.2em .45em;border-bottom:1px solid #dadada}
  th:first-child{text-align:left}
  .message{white-space:pre-wrap;border-left:3px solid #ad2c4d;padding-left:.75em}
  .prompt{margin-top:.6em;break-inside:avoid}
  [role=textbox]{min-height:2.45em;white-space:pre-wrap;border:1px solid #858585;border-radius:4px;padding:.3em}
  :focus-visible{outline:3px solid #ad2c4d;outline-offset:-3px}
  @page{size:letter;margin:.45in}
  @media print{
    body{max-width:none;margin:0;padding:0;font:10pt/1.27 "Segoe UI",sans-serif}
    section,tr{break-inside:avoid}
    .data{overflow:visible}
    td,th{padding:.14em .28em}
    .instructions{display:none}
    [role=textbox]{border:0;border-bottom:1px solid #858585;border-radius:0;outline:0}
  }
</style></head><body>
<header><strong>WorkforceAP</strong> · Counselor review · ${text(report.version)}
<h1>Spreadsheet Detective</h1>
<p>${text(report.occupation)} · ${text(report.course)}</p></header>
<main>
<p>Practice only. Expected = quantity × unit price. Difference = reported − expected (USD).</p>
${report.attempts.map(evidence).join('')}
<h2>Message to a colleague</h2>
<p class="message" dir="auto">${text(report.note || 'No message provided.')}</p>
<h2>Counselor feedback</h2>
<p class="instructions">Type below, then print or save as PDF to keep your feedback. Edits are not saved here.</p>
${prompts.map((prompt, index) => `<div class="prompt"><b id="p${index}">${prompt}</b>
<div role="textbox" contenteditable="plaintext-only" aria-multiline="true" aria-labelledby="p${index}" spellcheck="false"></div></div>`).join('')}
</main></body></html>`;
}
