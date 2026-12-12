/**
 * Money helpers. All arithmetic happens in integer minor units (paise, cents, ...)
 * so totals never suffer from float drift. Rounding is half-up everywhere.
 *
 * public/js/app.js mirrors computeTotals for the editor's live preview; keep the
 * two in sync (test/money.test.js checks they agree).
 */

export const CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'SGD', 'AED', 'AUD', 'CAD', 'JPY'];

// Hard ceiling keeps every value inside a Postgres INTEGER column.
export const MAX_MINOR = 2_000_000_000;

const exponentCache = new Map();

/** Number of decimal places the currency uses (INR 2, JPY 0, ...). */
export function minorExponent(currency) {
  if (!exponentCache.has(currency)) {
    const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;
    exponentCache.set(currency, digits);
  }
  return exponentCache.get(currency);
}

/**
 * n * 10^digits without binary artefacts: 1.005 * 100 is 100.49999999999999 in floating
 * point, which would round down. Trimming to 15 significant digits restores 100.5.
 */
const shift = (n, digits) => Number((Number(n) * 10 ** digits).toPrecision(15));

/** 1499.5 INR -> 149950 */
export function toMinor(amount, currency) {
  const n = Number(amount);
  if (!Number.isFinite(n)) throw new RangeError(`Invalid amount: ${amount}`);
  const minor = Math.round(shift(n, minorExponent(currency)));
  if (Math.abs(minor) > MAX_MINOR) throw new RangeError('Amount is too large');
  return minor;
}

/** 149950 INR -> 1499.5 */
export function fromMinor(minor, currency) {
  return Number(minor) / 10 ** minorExponent(currency);
}

/** Round to 3 decimal places (quantity and tax-rate precision, e.g. 7.5 hours, 18.125 %). */
export const round3 = (q) => Math.round(shift(q, 3)) / 1000;

/** Quantity x unit price, rounded half-up to a whole minor unit using exact integer maths. */
export function lineAmount(quantity, unitPriceMinor) {
  return Math.round((Math.round(shift(quantity, 3)) * unitPriceMinor) / 1000);
}

/**
 * Compute line amounts and invoice totals. Tax applies after the discount, and the
 * discount is capped at the subtotal.
 * @param {{quantity:number, unitPriceMinor:number}[]} items
 * @param {{taxRate?:number, discountMinor?:number}} opts
 */
export function computeTotals(items, { taxRate = 0, discountMinor = 0 } = {}) {
  const lines = items.map((it) => ({
    ...it,
    quantity: round3(it.quantity),
    amountMinor: lineAmount(it.quantity, it.unitPriceMinor),
  }));
  const subtotal = lines.reduce((s, l) => s + l.amountMinor, 0);
  if (subtotal > MAX_MINOR) throw new RangeError('Invoice total is too large');
  const discount = Math.min(Math.max(0, Math.round(discountMinor)), subtotal);
  const taxable = subtotal - discount;
  const rateMilli = Math.round(shift(taxRate, 3)); // 18.125 % -> 18125
  const tax = Math.round((taxable * rateMilli) / 100_000);
  const total = taxable + tax;
  if (total > MAX_MINOR) throw new RangeError('Invoice total is too large');
  return {
    lines,
    taxRate: rateMilli / 1000,
    subtotalMinor: subtotal,
    discountMinor: discount,
    taxMinor: tax,
    totalMinor: total,
  };
}

/** Locale-aware display, e.g. ₹1,49,950.00 or $1,499.50 */
export function formatMoney(minor, currency) {
  const locale = currency === 'INR' ? 'en-IN' : 'en-US';
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(fromMinor(minor, currency));
}
