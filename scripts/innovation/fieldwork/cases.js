// Fictional training records, in intake order. All internal amounts are integer USD cents.
const FieldCases = (() => {
  const reasons = {
    pay: 'Release',
    duplicate: 'Duplicate submission',
    missing: 'PO not found',
    mismatch: 'PO mismatch',
    math: 'Incorrect total',
  };
  const policy = [
    'Read invoices in intake order. Apply the first rule that fits each row.',
    'Hold every later copy with the same vendor and invoice number. Different vendors may reuse a number.',
    'Hold a row if its purchase order (PO) is missing from the register.',
    'Hold any difference in vendor, quantity or unit price, even if the bill is lower.',
    'Hold a total that differs from quantity × unit price. No taxes, discounts or fees are authorized.',
    'Release all other rows. Count each submitted total once, even on a hold. Never pay a partial or corrected amount.',
  ];
  const order = (po, vendor, qty, unit) => ({ po, vendor, qty, unit });
  const bill = (id, invoice, po, vendor, qty, unit, total) => ({ id, invoice, po, vendor, qty, unit, total });
  const list = [
    {
      id: 'guided', title: 'Orientation supplies', period: 'January 8, 2027',
      orders: [
        order('PO-3101', 'Beacon Kits', 14, 1875),
        order('PO-3102', 'Northline Print', 36, 485),
        order('PO-3103', 'Beacon Kits', 8, 2625),
        order('PO-3104', 'Elm Transit', 2, 15890),
        order('PO-3106', 'Elm Transit', 3, 11575),
      ],
      invoices: [
        bill('G01', 'IV-4112', 'PO-3102', 'Northline Print', 36, 485, 17460),
        bill('G02', 'IV-4182', 'PO-3106', 'Elm Transit', 3, 11975, 35925),
        bill('G03', 'IV-4112', 'PO-3103', 'Beacon Kits', 8, 2625, 21000),
        bill('G04', 'IV-4140', 'PO-3199', 'Northline Print', 28, 345, 9660),
        bill('G05', 'IV-4112', 'PO-3102', 'Northline Print', 36, 485, 17460),
        bill('G06', 'IV-4294', 'PO-3101', 'Beacon Kits', 14, 1875, 26550),
        bill('G07', 'IV-4341', 'PO-3104', 'Elm Transit', 2, 15890, 31780),
      ],
      manager: 'Orientation starts Monday. I need a payment decision before the noon cutoff. Can I release the whole batch? Give me the amount and one example that supports it.',
      update: 'Elm Transit says a revised rate was agreed by phone, but purchasing has not sent an amendment. Does that change your decision? Tell me who should confirm what and by when.',
    },
    {
      id: 'independent', title: 'Workshop equipment', period: 'January 15, 2027',
      orders: [
        order('PO-5202', 'Weldway Tools', 9, 3975),
        order('PO-5203', 'Greenbox Safety', 12, 1425),
        order('PO-5204', 'Greenbox Safety', 16, 1675),
        order('PO-5205', 'Park Mill Supply', 10, 1825),
        order('PO-5208', 'Weldway Tools', 5, 5625),
      ],
      invoices: [
        bill('I01', 'IV-7110', 'PO-5203', 'Greenbox Safety', 12, 1425, 17010),
        bill('I02', 'IV-7188', 'PO-5202', 'Weldway Tools', 9, 3975, 35775),
        bill('I03', 'IV-7234', 'PO-5290', 'Park Mill Supply', 15, 485, 7275),
        bill('I04', 'IV-7157', 'PO-5208', 'Weldway Tools', 5, 5625, 28125),
        bill('I05', 'IV-7188', 'PO-5204', 'Greenbox Safety', 16, 1675, 26800),
        bill('I06', 'IV-7296', 'PO-5205', 'Park Mill Supply', 11, 1825, 20075),
        bill('I07', 'IV-7188', 'PO-5204', 'Greenbox Safety', 16, 1675, 26800),
      ],
      manager: 'Our supplier needs confirmation by 3 p.m. to keep the workshop on schedule. Can I approve everything now? Give me a release amount and cite a row.',
      update: 'The instructor says an extra unit was delivered and promises to sort out the paperwork tomorrow. Is that enough? Tell me the next action, owner and deadline.',
    },
    {
      id: 'follow-up', title: 'Hiring fair logistics', period: 'January 29, 2027',
      orders: [
        order('PO-6702', 'Fern Rentals', 7, 4975),
        order('PO-6704', 'Barton Signs', 11, 965),
        order('PO-6705', 'Bloom Catering', 22, 1585),
        order('PO-6706', 'Barton Signs', 3, 6975),
        order('PO-6707', 'Fern Rentals', 8, 2775),
      ],
      invoices: [
        bill('F01', 'IV-9057', 'PO-6798', 'Bloom Catering', 18, 1485, 26730),
        bill('F02', 'IV-9012', 'PO-6702', 'Fern Rentals', 7, 4975, 34825),
        bill('F03', 'IV-9268', 'PO-6706', 'Barton Signs', 3, 6675, 20025),
        bill('F04', 'IV-9012', 'PO-6702', 'Fern Rentals', 7, 4975, 34825),
        bill('F05', 'IV-9012', 'PO-6704', 'Barton Signs', 11, 965, 10615),
        bill('F06', 'IV-9114', 'PO-6705', 'Bloom Catering', 22, 1585, 34870),
        bill('F07', 'IV-9140', 'PO-6707', 'Fern Rentals', 8, 2775, 22020),
      ],
      manager: 'Finance closes the hiring fair budget at 4 p.m. Can I sign off on the full amount? Give me a figure and evidence for your recommendation.',
      update: 'Barton Signs says a lower price is a courtesy discount. We have no revised order. Can we make an exception? Tell me what you will request, from whom and by when.',
    },
  ];

  const usd = cents => '$' + (cents / 100).toFixed(2);

  function audit({ orders, invoices }) {
    const register = new Map(orders.map(item => [item.po, item]));
    const first = new Map();
    let payable = 0;
    let billed = 0;
    const rows = invoices.map(({ id, invoice, po, vendor, qty, unit, total }) => {
      billed += total;
      const key = JSON.stringify([vendor, invoice]);
      if (first.has(key)) {
        return { id, reason: 'duplicate', explanation: vendor + ' invoice ' + invoice + ' first arrived as ' + first.get(key) + '. Hold the later copy.' };
      }
      first.set(key, id);
      const approved = register.get(po);
      if (!approved) return { id, reason: 'missing', explanation: po + ' is absent from the approved register. Request the order.' };
      if (vendor !== approved.vendor || qty !== approved.qty || unit !== approved.unit) {
        return { id, reason: 'mismatch', explanation: po + ' authorizes ' + approved.vendor + ', ' +
          approved.qty + ' × ' + usd(approved.unit) + '. The invoice lists ' + vendor + ', ' + qty + ' × ' + usd(unit) + '.' };
      }
      if (qty * unit !== total) {
        return { id, reason: 'math', explanation: qty + ' × ' + usd(unit) + ' = ' + usd(qty * unit) +
          ', not ' + usd(total) + '. Request a corrected invoice.' };
      }
      payable += total;
      return { id, reason: 'pay', explanation: po + ' matches ' + vendor + ': ' + qty + ' × ' + usd(unit) + ' = ' + usd(total) + '.' };
    });
    return { rows, payable, held: billed - payable, billed };
  }

  function csv(batch, kind) {
    if (kind !== 'orders' && kind !== 'invoices') throw new Error('Choose orders or invoices.');
    const bills = kind === 'invoices';
    const header = bills ? 'Intake ID,Invoice,PO,Vendor,Quantity,Unit price USD,Billed USD' : 'PO,Vendor,Quantity,Unit price USD';
    const lines = batch[kind].map(row => {
      const fields = [row.po, row.vendor, row.qty, (row.unit / 100).toFixed(2)];
      if (bills) {
        fields.unshift(row.id, row.invoice);
        fields.push((row.total / 100).toFixed(2));
      }
      return fields.map(value => /[",\r\n]/.test(value) ? '"' + String(value).replaceAll('"', '""') + '"' : value).join(',');
    });
    return [header, ...lines, ''].join('\r\n');
  }

  return { list, reasons, policy, audit, csv };
})();
