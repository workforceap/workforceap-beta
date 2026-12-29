import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import JSZip from 'jszip';

type Order = { po: string; vendor: string; qty: number; unit: number };
type Invoice = Order & { id: string; invoice: string; total: number };
type Batch = {
  id: string; title: string; period: string; orders: Order[]; invoices: Invoice[];
};
type Cases = {
  list: Batch[];
  policy: string[];
  reasons: Record<'duplicate' | 'missing' | 'mismatch' | 'math' | 'pay', string>;
};

const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const pkg = 'http://schemas.openxmlformats.org/package/2006';
const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');

// Keep cell styles named at the point of use. Each entry becomes one shared Excel XF.
function xf(font = 0, fill = 0, number = 0, align = 'left', border = 0, wrap = false) {
  return `<xf xfId="0" fontId="${font}" fillId="${fill}" numFmtId="${number}" borderId="${border}"
    applyFont="1" applyFill="1" applyNumberFormat="1" applyBorder="1" applyAlignment="1">
    <alignment horizontal="${align}" vertical="center" wrapText="${Number(wrap)}"/></xf>`;
}
const styles = {
  text: xf(), title: xf(1, 0, 0, 'left', 1), heading: xf(2), bold: xf(3),
  header: xf(3, 2, 0, 'center'), date: xf(0, 0, 165, 'center'), note: xf(4),
  marker: xf(5, 0, 0, 'center'), rule: xf(6),
  count: xf(0, 0, 3, 'right'), money: xf(0, 0, 164, 'right'),
  band: xf(0, 3), bandCount: xf(0, 3, 3, 'right'), bandMoney: xf(0, 3, 164, 'right'),
  choice: xf(0, 4, 0, 'center', 2), evidence: xf(0, 4, 49, 'left', 2, true),
  total: xf(3, 0, 164, 'right'), next: xf(0, 0, 0, 'center'),
};
const styleNames = Object.keys(styles);
function styleSheet() {
  const font = (color: string, emphasis = '', size = 10) =>
    `<font>${emphasis}<sz val="${size}"/><color rgb="FF${color}"/><name val="Helvetica Neue"/></font>`;
  const solid = (color: string) =>
    `<fill><patternFill patternType="solid"><fgColor rgb="FF${color}"/><bgColor rgb="FF${color}"/></patternFill></fill>`;
  return `<styleSheet xmlns="${main}">
    <numFmts count="2">
      <numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00"/>
      <numFmt numFmtId="165" formatCode="mmm d, yyyy"/>
    </numFmts>
    <fonts count="7">
      ${font('1A1A1A')}${font('1A1A1A', '<b/>', 14)}${font('AD2C4D', '<b/>')}${font('1A1A1A', '<b/>')}
      ${font('534D4A', '<i/>')}${font('D1CBC7')}${font('534D4A')}
    </fonts>
    <fills count="5">
      <fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>
      ${solid('F2F2F2')}${solid('FAF8F6')}${solid('FFF2CA')}
    </fills>
    <borders count="3">
      <border/><border><bottom style="thin"><color rgb="FFDDBAC4"/></bottom></border>
      <border><right style="thin"><color rgb="FFEBDAAB"/></right><bottom style="thin"><color rgb="FFEBDAAB"/></bottom></border>
    </borders>
    <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
    <cellXfs count="${styleNames.length}">${Object.values(styles).join('')}</cellXfs>
    <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
    <dxfs count="2">
      <dxf><font><b/><color rgb="FF991B1B"/></font>${solid('FEE2E2')}</dxf>
      <dxf><font><b/><color rgb="FF714706"/></font>${solid('FFF2CA')}</dxf>
    </dxfs>
  </styleSheet>`;
}

type Value = string | number | null;
const cell = (value: Value, style: keyof typeof styles, formula?: string) => ({ value, style, formula });
type Cell = Value | ReturnType<typeof cell>;

// Only authored expressions become formulas; invoice numbers and other data are literal text.
function row(n: number, cells: Cell[], height = 17, start = 'B') {
  const content = cells.map((item, i) => {
    if (item === null) return '';
    const { value, style, formula } = typeof item === 'object' ? item : cell(item, 'text');
    const address = String.fromCharCode(start.charCodeAt(0) + i) + n;
    const open = `<c r="${address}" s="${styleNames.indexOf(style)}"`;
    if (value === null) return open + '/>';
    if (typeof value === 'string' && !formula) return `${open} t="inlineStr"><is><t>${xml(value)}</t></is></c>`;
    const expression = formula ? `<f>${xml(formula)}</f>` : '';
    return `${open} t="${typeof value === 'string' ? 'str' : 'n'}">${expression}<v>${xml(String(value))}</v></c>`;
  }).join('');
  return `<row r="${n}" ht="${height}" customHeight="1">${content}</row>`;
}

const headers = (...titles: string[]) => titles.map(t => cell(t, 'header'));
// The left table starts in B. Place totals and counts by column, not by hand-counting blanks.
function alongside(left: Cell[], column: 'H' | 'J', right: Cell[]) {
  const gapWidth = column.charCodeAt(0) - 'B'.charCodeAt(0) - left.length;
  return [...left, ...Array<Cell>(gapWidth).fill(null), ...right];
}
function section(n: number, title: string, second?: string) {
  const left = [cell(title, 'heading')];
  const titles = second ? alongside(left, 'H', [cell(second, 'heading')]) : left;
  return row(n, [cell('x', 'marker'), ...titles], 20, 'A');
}
const gap = (n: number) => row(n, [], 8);
const widths = [2, 22.13, 18.5, 12.63, 19.5, 7.88, 11.88, 14.38, 23.13, 32.25];

function worksheet(batch: Batch, tab: string, { reasons, policy }: Cases) {
  const { invoices, orders } = batch;
  const labels = [reasons.duplicate, reasons.missing, reasons.mismatch, reasons.math, reasons.pay];
  // Reject shape drift instead of silently omitting data from the fixed print layout or totals.
  if (invoices.length !== 7 || orders.length !== 5 || policy.length !== 6 || !labels.every(Boolean)) {
    throw new Error('Review the practice sheet layout for ' + batch.id);
  }
  const date = Date.parse(batch.period + ' 00:00:00 UTC') / 86_400_000 + 25569;
  if (!Number.isInteger(date)) throw new Error('Invalid practice date for ' + batch.id);
  const billed = invoices.reduce((sum, bill) => sum + bill.total, 0) / 100;

  // Cache only the initial, unanswered state. No reference decisions enter this file.
  const summary: Cell[][] = [
    [
      // SUM and SUMIF can differ below a cent even when all bills are released.
      cell(billed, 'total', 'IF(COUNT(H10:H16)=ROWS(H10:H16),ROUND(SUM(H10:H16),2),"Check bills")'),
      cell('Incomplete', 'total', 'IF(AND(I23=0,ISNUMBER(H20)),ROUND(SUMIF(I10:I16,B32,H10:H16),2),"Incomplete")'),
      cell('Incomplete', 'total', 'IF(ISNUMBER(I20),ROUND(H20-I20,2),"Incomplete")'),
    ],
    [],
    headers('Decisions', 'Left to decide', 'Next step'),
    [
      cell(0, 'count', 'SUM(J28:J32)'),
      cell(invoices.length, 'count', 'ROWS(I10:I16)-H23'),
      cell('Finish the decisions', 'next', 'IF(NOT(ISNUMBER(H20)),"Check billed amounts",'
        + 'IF(COUNTA(I10:I16)>H23,"Use the decision list",IF(I23>0,"Finish the decisions","Enter choices in the browser")))'),
    ],
    [],
  ];
  const rows = [
    gap(1),
    row(2, [cell('WorkforceAP: ' + batch.title, 'title'), ...Array<Cell>(8).fill(cell(null, 'title'))], 24),
    row(3, [cell(tab, 'heading'), cell(date, 'date'), null, cell('Fictional training records in U.S. dollars', 'note')]),
    gap(4),
    row(5, ['Read the rules below. Choose a decision in column I and note the evidence in column J. Keep the invoices in intake order.']),
    row(6, ['Your totals reflect your choices. To check your work, enter your decisions and release amount in the browser.']),
    gap(7),
    section(8, 'Invoices in intake order'),
    row(9, headers('Intake ID', 'Invoice', 'PO', 'Vendor', 'Qty', 'Unit price', 'Billed', 'Your decision', 'Your evidence')),
    ...invoices.map((bill, i) => row(10 + i, [
      ...[bill.id, bill.invoice, bill.po, bill.vendor].map(s => cell(s, i % 2 ? 'band' : 'text')),
      cell(bill.qty, i % 2 ? 'bandCount' : 'count'),
      cell(bill.unit / 100, i % 2 ? 'bandMoney' : 'money'),
      cell(bill.total / 100, i % 2 ? 'bandMoney' : 'money'),
      cell(null, 'choice'), cell(null, 'evidence'),
    ], 31)),
    gap(17),
    section(18, 'Approved purchase orders', 'Your recommendation'),
    row(19, alongside(headers('PO', 'Vendor', 'Qty', 'Unit price'), 'H', headers('Billed', 'Release', 'Hold'))),
    ...orders.map((order, i) => row(20 + i, alongside([
      cell(order.po, i % 2 ? 'band' : 'text'), cell(order.vendor, i % 2 ? 'band' : 'text'),
      cell(order.qty, i % 2 ? 'bandCount' : 'count'), cell(order.unit / 100, i % 2 ? 'bandMoney' : 'money'),
    ], 'H', summary[i]))),
    gap(25),
    section(26, 'Decision rules'),
    row(27, alongside([policy[0]], 'J', headers('Your count'))),
    ...labels.map((name, i) => row(28 + i, alongside(
      [cell(name, 'bold'), cell(policy[i + 1], 'rule')], 'J',
      [cell(0, 'count', `COUNTIF($I$10:$I$16,$B${28 + i})`)],
    ))),
  ];
  return `<worksheet xmlns="${main}">
    <sheetPr><tabColor rgb="FFAD2C4D"/><pageSetUpPr fitToPage="1"/></sheetPr>
    <dimension ref="A1:J32"/>
    <sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews>
    <sheetFormatPr defaultRowHeight="17"/>
    <cols>${widths.map((width, i) =>
      `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`).join('')}</cols>
    <sheetData>${rows.join('')}</sheetData>
    <conditionalFormatting sqref="I10:I16"><cfRule type="expression" dxfId="0" priority="1">
      <formula>${xml('AND(I10<>"",I10<>$B$28,I10<>$B$29,I10<>$B$30,I10<>$B$31,I10<>$B$32)')}</formula>
    </cfRule></conditionalFormatting>
    <conditionalFormatting sqref="J23"><cfRule type="expression" dxfId="1" priority="2">
      <formula>OR(I23&gt;0,NOT(ISNUMBER(H20)))</formula>
    </cfRule></conditionalFormatting>
    <dataValidations count="1">
      <dataValidation type="list" errorStyle="stop" allowBlank="1" showErrorMessage="1"
        error="Choose a decision from the list." sqref="I10:I16"><formula1>$B$28:$B$32</formula1></dataValidation>
    </dataValidations>
    <printOptions horizontalCentered="1"/>
    <pageMargins left="0.3" right="0.3" top="0.4" bottom="0.4" header="0.15" footer="0.15"/>
    <pageSetup paperSize="1" orientation="landscape" fitToWidth="1" fitToHeight="1"/>
  </worksheet>`;
}

export async function buildWorkbook(): Promise<Buffer> {
  const source = await readFile(join(__dirname, '../fieldwork/cases.js'), 'utf8');
  const cases: Cases = runInNewContext(source + '\nFieldCases', {}, { timeout: 1000 });
  const tabs = ['Guided', 'Independent', 'Follow-up'];
  if (cases.list.length !== tabs.length || cases.list.some((b, i) => b.id !== tabs[i].toLowerCase())) {
    throw new Error('Review the case order in Analyst practice.');
  }

  const zip = new JSZip();
  // JSZip otherwise stamps entries (including implicit directories) with the current time.
  function add(name: string, body: string) {
    zip.file(name, '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + body,
      { date: new Date(Date.UTC(2000, 0, 1)), createFolders: false });
  }
  const parts = tabs.map((_, i) => `worksheets/sheet${i + 1}.xml`);
  const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
  const override = (name: string, kind: string) => `<Override PartName="/xl/${name}" ContentType="${mime}${kind}+xml"/>`;
  add('[Content_Types].xml', `<Types xmlns="${pkg}/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    ${override('workbook.xml', 'sheet.main')}${override('styles.xml', 'styles')}
    ${parts.map(part => override(part, 'worksheet')).join('')}
  </Types>`);
  const relationship = (id: number, kind: string, part: string) =>
    `<Relationship Id="rId${id}" Type="${office}/${kind}" Target="${part}"/>`;
  add('_rels/.rels', `<Relationships xmlns="${pkg}/relationships">${relationship(1, 'officeDocument', 'xl/workbook.xml')}</Relationships>`);
  add('xl/_rels/workbook.xml.rels', `<Relationships xmlns="${pkg}/relationships">
    ${parts.map((part, i) => relationship(i + 1, 'worksheet', part)).join('')}
    ${relationship(parts.length + 1, 'styles', 'styles.xml')}
  </Relationships>`);
  add('xl/workbook.xml', `<workbook xmlns="${main}" xmlns:r="${office}">
    <bookViews><workbookView activeTab="0"/></bookViews>
    <sheets>${tabs.map((tab, i) => `<sheet name="${tab}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>
    <calcPr calcId="0" calcMode="auto" fullCalcOnLoad="1"/>
  </workbook>`);
  add('xl/styles.xml', styleSheet());
  cases.list.forEach((batch, i) => add('xl/' + parts[i], worksheet(batch, tabs[i], cases)));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
