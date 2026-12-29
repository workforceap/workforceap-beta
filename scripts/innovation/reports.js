// The six synthetic reports are paired by context. No check report is offered in practice.
const scenarios = [
  { title: 'Purchase report',
    practice: [['1041', 4, 2500, 10000], ['1042', 3, 4000, 12000], ['1043', 5, 2000, 15000], ['1044', 2, 7500, 15000]],
    check: [['2071', 3, 1400, 4200], ['2072', 7, 1600, 13200], ['2073', 4, 2600, 10400], ['2074', 6, 2200, 13200]] },
  { title: 'Supply invoice',
    practice: [['3011', 3, 1250, 3750], ['3012', 6, 725, 4350], ['3013', 4, 950, 3800], ['3014', 8, 650, 4200]],
    check: [['4081', 6, 875, 4250], ['4082', 7, 450, 3150], ['4083', 5, 1250, 6250], ['4084', 3, 650, 1950]] },
  { title: 'Equipment rental',
    practice: [['5011', 2, 3750, 7500], ['5012', 3, 2400, 9200], ['5013', 4, 1875, 7500], ['5014', 6, 1200, 7200]],
    check: [['6021', 4, 4500, 18000], ['6022', 8, 1750, 14000], ['6023', 5, 3200, 16000], ['6024', 6, 2250, 15500]] },
];

function reportRows(scenario, independent) {
  return (independent ? scenario.check : scenario.practice)
    .map(([id, qty, cents, shown]) => ({ id, qty, cents, shown }));
}
function dollars(value) {
  return (value / 100).toFixed(2);
}
function readCents(input) {
  const match = /^\$?(\d{1,6})(?:\.(\d{1,2}))?$/.exec(input.trim());
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
}
function dataset(rows) {
  return ['Order,Quantity,Unit price USD,Reported total USD',
    ...rows.map(row => [row.id, row.qty, dollars(row.cents), dollars(row.shown)].join(',')), ''].join('\r\n');
}
function grade(rows, chosen, entered) {
  const discrepancy = rows.find(row => row.qty * row.cents !== row.shown);
  const expected = discrepancy.qty * discrepancy.cents;
  return { discrepancy, expected, correct: chosen === discrepancy.id && entered === expected };
}
