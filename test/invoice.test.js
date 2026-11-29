const assert = require('node:assert/strict');
const test = require('node:test');
const invoice = require('../lib/invoice');
const orders = require('../lib/orders');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

function recordOrder(items, coupon = '') {
  const db = { nextOrderId: 1, orders: [] };
  const billed = pricing.computeTotals(items, coupon);
  const order = orders.add(db, { ...billed, items, coupon, date: '12/11/2021' });
  return { db, billed, order };
}

test('the invoice uses the billing split for an odd GST paisa', () => {
  const { billed, order } = recordOrder([{ name: 'Tea', price: 100.05, qty: 1 }]);
  const { rows, ...figures } = invoice.computeInvoiceFigures(order);

  assert.equal(order.total, 118.06);
  assert.deepEqual([billed.cgst, billed.sgst], [9.01, 9]);
  assert.deepEqual(figures, {
    subtotal: 100.05, discount: 0, tax: 18.01, cgst: 9.01, sgst: 9, total: 118.06
  });
  assert.deepEqual(rows, [{
    name: 'Tea', sku: '-', hsn: '-', qty: 1, price: 100.05,
    gstPercent: 18, line: 100.05, taxable: 100.05, lineTax: 18.01
  }]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice figures use billed HSN rates and post-discount line tax', () => {
  const { billed, order } = recordOrder([
    { id: 1, name: 'Rice', hsn: '1006', price: 250, qty: 2 },
    { id: 2, name: 'Ghee', hsn: '0405', price: 100, qty: 1 }
  ], 'SAVE10');
  const { rows, ...figures } = invoice.computeInvoiceFigures(order);

  assert.deepEqual(billed.lines.map(({ gstPercent, discount, taxable, tax }) =>
    [gstPercent, discount, taxable, tax]), [[5, 50, 450, 22.5], [12, 10, 90, 10.8]]);
  assert.deepEqual([order.subtotal, order.discount, order.tax, order.total], [600, 60, 33.3, 573.3]);
  assert.deepEqual([billed.cgst, billed.sgst], [16.65, 16.65]);
  assert.deepEqual(rows.map(({ hsn, gstPercent, line, lineTax }) =>
    [hsn, gstPercent, line, lineTax]), [['1006', 5, 500, 22.5], ['0405', 12, 100, 10.8]]);
  assert.deepEqual(figures, {
    subtotal: 600, discount: 60, tax: 33.3, cgst: 16.65, sgst: 16.65, total: 573.3
  });
});

test('the invoice uses the capped billing discount', () => {
  const { order } = recordOrder([{ name: 'Tea', price: 2000, qty: 1 }], 'SAVE10');
  const figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual([order.discount, order.tax, order.total], [150, 333, 2183]);
  assert.deepEqual([figures.discount, figures.tax, figures.total], [150, 333, 2183]);
});

test('the invoice applies no discount for expired or below-minimum coupons', () => {
  const cases = [
    { code: 'DIWALI20', price: 1000, total: 1180 },
    { code: 'FLAT50', price: 40, total: 47.2 }
  ];

  for (const { code, price, total } of cases) {
    const item = { name: 'Tea', price, qty: 1 };
    const billed = pricing.computeTotals([item], code);
    const figures = invoice.computeInvoiceFigures({ items: [item], coupon: code });

    assert.equal(billed.discount, 0, code);
    assert.equal(billed.total, total, code);
    assert.equal(figures.discount, 0, code);
    assert.equal(figures.total, total, code);
  }
});

test('the invoice uses the billing interpretation of explicit GST rates', () => {
  const items = [5, 0.05, 0].map(gstRate => ({ name: 'Item', price: 100, qty: 1, gstRate }));
  const billed = pricing.computeTotals(items);
  const figures = invoice.computeInvoiceFigures({ items });

  assert.deepEqual(billed.lines.map(({ gstPercent, tax }) => [gstPercent, tax]),
    [[5, 5], [5, 5], [0, 0]]);
  assert.deepEqual(figures.rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]),
    [[5, 5], [5, 5], [0, 0]]);
});

test('invoice GST sums the rounded line taxes used for billing', () => {
  const items = [
    { name: 'Tea', price: 0.03, qty: 1 },
    { name: 'Coffee', price: 0.03, qty: 1 }
  ];
  const { order } = recordOrder(items);
  const figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual([order.tax, order.total], [0.02, 0.08]);
  assert.deepEqual(figures.rows.map(row => row.lineTax), [0.01, 0.01]);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [0.02, 0.01, 0.01, 0.08]);
});

test('CURRENT BEHAVIOUR: a GST-only mismatch is flagged by reconciliation but prints no notice', () => {
  const { db, order } = recordOrder([{ name: 'Tea', price: 100, qty: 1 }]);
  order.tax = 17;

  const report = reports.getGstReconciliation(db);
  assert.equal(report.totalChecked, 1);
  assert.equal(report.mismatchCount, 1);
  assert.equal(report.totalDelta, 0);
  const { ledgerTax, invoiceTax, delta, matched } = report.rows[0];
  assert.deepEqual({ ledgerTax, invoiceTax, delta, matched }, {
    ledgerTax: 17, invoiceTax: 18, delta: 0, matched: false
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('the printed invoice matches billed GST and total for a discounted mixed-HSN order', () => {
  const { order } = recordOrder([
    { id: 1, name: 'Rice', hsn: '1006', price: 250, qty: 2 },
    { id: 2, name: 'Ghee', hsn: '0405', price: 100, qty: 1 }
  ], 'SAVE10');

  const html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">₹573\.30/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹33\.30/);
  assert.match(html, /₹450\.00<\/td><td class="r">5%<\/td><td class="r">₹22\.50/);
  assert.match(html, /₹90\.00<\/td><td class="r">12%<\/td><td class="r">₹10\.80/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('the invoice explains a taxable value rounding difference while matching the bill', () => {
  const items = [1, 2, 3].map(id => ({ id, name: 'Tea', price: 100.10, qty: 1 }));
  const { order } = recordOrder(items, 'FLAT50');

  const html = invoice.render(order);
  assert.equal(order.total, 295.36);
  assert.match(html, /Taxable value rounding included in total: \+₹0\.01/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹295\.36/);
});
