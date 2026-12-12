import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { computeTotals, toMinor, fromMinor, formatMoney, minorExponent, lineAmount, round3, CURRENCIES } from '../src/lib/money.js';

test('minor unit conversion respects currency precision', () => {
  assert.equal(minorExponent('INR'), 2);
  assert.equal(minorExponent('JPY'), 0);
  assert.equal(toMinor(1499.5, 'INR'), 149950);
  assert.equal(toMinor(0.1 + 0.2, 'USD'), 30); // no float drift
  assert.equal(toMinor(1500, 'JPY'), 1500);
  assert.equal(toMinor(1500.5, 'JPY'), 1501);
  assert.equal(fromMinor(149950, 'INR'), 1499.5);
});

test('rounding is half-up despite binary floats (1.005 -> 1.01)', () => {
  // 1.005 * 100 === 100.49999999999999 in IEEE 754; naive Math.round gives 100.
  assert.equal(toMinor(1.005, 'INR'), 101);
  assert.equal(toMinor(0.145, 'USD'), 15);
  assert.equal(toMinor(1.255, 'EUR'), 126);
  assert.equal(round3(1.0005), 1.001);
  assert.equal(lineAmount(1.005, 100), 101); // quantity 1.005 x 1.00
});

test('rejects nonsense amounts', () => {
  assert.throws(() => toMinor('abc', 'INR'), RangeError);
  assert.throws(() => toMinor(1e12, 'INR'), RangeError);
  assert.throws(() => computeTotals([{ quantity: 1_000_000, unitPriceMinor: 1_000_000_000 }]), RangeError);
});

test('computes subtotal, discount, tax and total', () => {
  const t = computeTotals(
    [
      { quantity: 1, unitPriceMinor: 1_800_000 },
      { quantity: 12, unitPriceMinor: 75_000 },
    ],
    { taxRate: 18, discountMinor: 0 },
  );
  assert.equal(t.subtotalMinor, 2_700_000);
  assert.equal(t.taxMinor, 486_000);
  assert.equal(t.totalMinor, 3_186_000);
});

test('tax applies after discount and discount is capped at subtotal', () => {
  const t = computeTotals([{ quantity: 2, unitPriceMinor: 10_000 }], { taxRate: 10, discountMinor: 5_000 });
  assert.equal(t.subtotalMinor, 20_000);
  assert.equal(t.discountMinor, 5_000);
  assert.equal(t.taxMinor, 1_500);
  assert.equal(t.totalMinor, 16_500);

  const capped = computeTotals([{ quantity: 1, unitPriceMinor: 1_000 }], { taxRate: 18, discountMinor: 9_999 });
  assert.equal(capped.discountMinor, 1_000);
  assert.equal(capped.taxMinor, 0);
  assert.equal(capped.totalMinor, 0);
});

test('fractional hours round to the nearest minor unit', () => {
  const t = computeTotals([{ quantity: 7.333, unitPriceMinor: 4_500 }]);
  assert.equal(t.lines[0].amountMinor, 32_999); // 7.333 * 45.00 = 329.985 -> 329.99
  assert.equal(computeTotals([{ quantity: 7.3334, unitPriceMinor: 4_500 }]).lines[0].quantity, 7.333); // 3-decimal quantities
});

test('tax rate is rounded to the 3 decimals the database stores', () => {
  // Without this, totals computed on create would differ from totals recomputed after a reload.
  const t = computeTotals([{ quantity: 1, unitPriceMinor: 1_000_000 }], { taxRate: 18.1234 });
  assert.equal(t.taxRate, 18.123);
  assert.equal(t.taxMinor, 181_230);
});

test('JPY has no minor unit', () => {
  const t = computeTotals([{ quantity: 3, unitPriceMinor: toMinor(1250, 'JPY') }], { taxRate: 10, discountMinor: toMinor(55, 'JPY') });
  assert.equal(t.subtotalMinor, 3750);
  assert.equal(t.taxMinor, 370); // 10% of 3695 = 369.5 -> 370
  assert.equal(t.totalMinor, 4065);
  assert.equal(formatMoney(t.totalMinor, 'JPY'), '¥4,065');
});

test('formats money per locale', () => {
  assert.equal(formatMoney(3_186_000, 'INR'), '₹31,860.00');
  assert.equal(formatMoney(1_234_567, 'USD'), '$12,345.67');
});

test('PITCH.md demo prompt totals ₹36,816.00', () => {
  // menu ₹18,000 + 12 x ₹750 + 3.5 h x ₹1,200, 18% GST
  const t = computeTotals(
    [
      { quantity: 1, unitPriceMinor: toMinor(18000, 'INR') },
      { quantity: 12, unitPriceMinor: toMinor(750, 'INR') },
      { quantity: 3.5, unitPriceMinor: toMinor(1200, 'INR') },
    ],
    { taxRate: 18 },
  );
  assert.equal(formatMoney(t.totalMinor, 'INR'), '₹36,816.00');
});

test('the editor live preview (public/js/app.js) matches the server exactly', async () => {
  const src = await readFile(new URL('../public/js/app.js', import.meta.url), 'utf8');
  const win = {};
  const doc = { addEventListener() {}, getElementById: () => null };
  new Function('window', 'document', src)(win, doc);
  const { previewTotals } = win.BillablePreview;

  // Deterministic pseudo-random inputs, including awkward decimals.
  let seed = 42;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  for (let i = 0; i < 2000; i++) {
    const cur = pick(CURRENCIES);
    const rows = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => ({
      quantity: pick(['1', '7.5', '7.333', '0.125', '12', '3.5', '1.005', String(Math.round(rnd() * 100_000) / 1000)]),
      unit_price: pick(['18000', '750', '1.005', '0.145', '45', '1999.99', String(Math.round(rnd() * 1_000_000) / 100)]),
    }));
    const discount = pick(['0', '', '100', '1.005', String(Math.round(rnd() * 50_000) / 100)]);
    const taxRate = pick(['0', '18', '5', '12.5', '18.125', '7.75']);

    const server = computeTotals(
      rows.map((r) => ({ quantity: Number(r.quantity), unitPriceMinor: toMinor(r.unit_price, cur) })),
      { taxRate: Number(taxRate), discountMinor: toMinor(discount || 0, cur) },
    );
    const browser = previewTotals(rows, discount, taxRate, cur);
    const ctx = JSON.stringify({ cur, rows, discount, taxRate });
    assert.deepEqual(
      browser.amounts,
      server.lines.map((l) => l.amountMinor),
      ctx,
    );
    assert.equal(browser.subtotal, server.subtotalMinor, ctx);
    assert.equal(browser.discount, server.discountMinor, ctx);
    assert.equal(browser.tax, server.taxMinor, ctx);
    assert.equal(browser.total, server.totalMinor, ctx);
  }
});
