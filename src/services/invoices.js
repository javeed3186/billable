import { z } from 'zod';
import { db } from '../db/index.js';
import { config } from '../config.js';
import { CURRENCIES, computeTotals, toMinor, fromMinor, formatMoney } from '../lib/money.js';
import { randomId, today, addDays, isIsoDate, UserError } from '../lib/util.js';
import { parseInput } from '../lib/validation.js';

/* ------------------------------------------------------------------ *
 * Validation. One set of schemas serves both the web editor and Claude
 * (the MCP tool schemas are built from these). Amounts arrive in major
 * units (e.g. 1499.50) and become integer minor units before anything
 * touches the database.
 * ------------------------------------------------------------------ */

export const isoDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the date format YYYY-MM-DD')
  .refine(isIsoDate, 'That date does not exist');
const text = (max) => z.string().trim().max(max);
const email = z.union([z.literal(''), z.string().trim().max(254).email('Client email looks invalid')]);

export const itemInput = z.object({
  description: z.string().trim().min(1, 'Each line item needs a description').max(500),
  quantity: z.coerce.number().positive('Quantity must be greater than 0').max(1_000_000).default(1),
  unit_price: z.coerce.number().min(0, 'Unit price cannot be negative').max(10_000_000),
});

export const clientInput = z.object({
  name: z.string().trim().min(1, 'Client name is required').max(200),
  email: email.optional(),
  address: text(1000).optional(),
});

export const currencyInput = z
  .string()
  .trim()
  .toUpperCase()
  .refine((c) => CURRENCIES.includes(c), `Currency must be one of ${CURRENCIES.join(', ')}`);

export const invoiceFields = {
  client: clientInput,
  items: z.array(itemInput).min(1, 'Add at least one line item').max(100, 'An invoice can have at most 100 line items'),
  currency: currencyInput.optional(),
  issue_date: isoDate.optional(),
  due_date: isoDate.optional(),
  due_in_days: z.coerce.number().int().min(0).max(365).optional(),
  tax_label: text(40).optional(),
  tax_rate: z.coerce.number().min(0).max(100).optional(),
  discount: z.coerce.number().min(0).max(10_000_000).optional(),
  notes: text(4000).optional(),
};

export const createInvoiceInput = z.object(invoiceFields);
export const updateInvoiceInput = z.object(invoiceFields).partial();

export const STATUSES = ['draft', 'sent', 'paid', 'void'];
export const LIST_FILTERS = ['all', 'draft', 'sent', 'overdue', 'paid', 'void'];
const EDITABLE = new Set(['draft', 'sent']);

/** Allowed status changes. Paid and void invoices are locked until moved back. */
export const TRANSITIONS = {
  draft: ['sent', 'void'],
  sent: ['paid', 'draft', 'void'],
  paid: ['sent'],
  void: ['draft'],
};

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

export const publicUrl = (inv) => `${config.appUrl}/i/${inv.public_id}`;
export const editUrl = (inv) => `${config.appUrl}/app/invoices/${encodeURIComponent(inv.number)}`;

export function displayStatus(inv) {
  if (inv.status === 'sent' && inv.due_date < today()) return 'overdue';
  return inv.status;
}

/** Escape LIKE wildcards so a search for "50%" matches literally. */
const likePattern = (s) => `%${String(s).replace(/[\\%_]/g, '\\$&')}%`;

/** Price line items and compute totals; out-of-range amounts become readable errors. */
function price(items, currency, { taxRate, discountMinor }) {
  try {
    return computeTotals(items, { taxRate, discountMinor });
  } catch (err) {
    if (err instanceof RangeError)
      throw new UserError(`${err.message}. The maximum invoice total is ${formatMoney(2_000_000_000, currency)}.`);
    throw err;
  }
}

function toMinorSafe(amount, currency) {
  try {
    return toMinor(amount, currency);
  } catch (err) {
    if (err instanceof RangeError) throw new UserError(err.message);
    throw err;
  }
}

const priceLines = (items, currency) =>
  items.map((it) => ({ description: it.description, quantity: it.quantity, unitPriceMinor: toMinorSafe(it.unit_price, currency) }));

/** Convert a stored minor amount to another currency's precision (same number, e.g. 1000.50 INR -> 1000.50 USD). */
const reprice = (minor, from, to) => (from === to ? minor : toMinorSafe(fromMinor(minor, from), to));

async function upsertClient(q, userId, client) {
  const existing = await q.one('SELECT * FROM clients WHERE user_id = $1 AND lower(name) = lower($2)', [userId, client.name]);
  if (!existing) {
    return q.one('INSERT INTO clients (user_id, name, email, address) VALUES ($1, $2, $3, $4) RETURNING *', [
      userId,
      client.name,
      client.email ?? '',
      client.address ?? '',
    ]);
  }
  // Omitted fields keep their value; an explicit '' clears it (the web editor always sends every field).
  return q.one('UPDATE clients SET email = COALESCE($2, email), address = COALESCE($3, address) WHERE id = $1 RETURNING *', [
    existing.id,
    client.email ?? null,
    client.address ?? null,
  ]);
}

/**
 * Next number for this user (INV-0001, INV-0002, ...). The caller must hold the per-user
 * lock taken by lockUser(), otherwise two concurrent creates would compute the same number.
 */
async function nextNumber(q, userId) {
  const row = await q.one(
    `SELECT COALESCE(MAX(NULLIF(regexp_replace(number, '\\D', '', 'g'), '')::int), 0) + 1 AS n
       FROM invoices WHERE user_id = $1`,
    [userId],
  );
  return `INV-${String(row.n).padStart(4, '0')}`;
}

/** Serialises invoice creation per user for the rest of the transaction. */
const lockUser = (q, userId) => q.one('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);

async function logEvent(q, invoiceId, kind, actor, detail = '') {
  await q.query('INSERT INTO invoice_events (invoice_id, kind, actor, detail) VALUES ($1, $2, $3, $4)', [invoiceId, kind, actor, detail]);
}

async function writeItems(q, invoiceId, lines) {
  await q.query('DELETE FROM invoice_items WHERE invoice_id = $1', [invoiceId]);
  for (const [i, l] of lines.entries()) {
    await q.query(
      `INSERT INTO invoice_items (invoice_id, position, description, quantity, unit_price_minor, amount_minor)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [invoiceId, i, l.description, l.quantity, l.unitPriceMinor, l.amountMinor],
    );
  }
}

/** Find an invoice owned by userId. Accepts "INV-0003", "inv-3" or just "3". */
async function findOwned(q, userId, number, { forUpdate = false } = {}) {
  const ref = String(number ?? '')
    .trim()
    .toUpperCase()
    .slice(0, 40);
  const digits = ref.replace(/\D/g, '');
  const candidates = [ref];
  if (digits) candidates.push(`INV-${digits.padStart(4, '0')}`);
  const inv = await q.one(
    `SELECT * FROM invoices WHERE user_id = $1 AND upper(number) = ANY($2::text[]) LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`,
    [userId, candidates],
  );
  if (!inv) throw new UserError(`Invoice ${ref || '(blank)'} not found`, 404);
  return inv;
}

/* ------------------------------------------------------------------ *
 * Commands
 * ------------------------------------------------------------------ */

export async function createInvoice(user, input, { actor = 'web' } = {}) {
  const data = parseInput(createInvoiceInput, input);
  const currency = data.currency ?? user.default_currency;
  const issueDate = data.issue_date ?? today();
  const dueDate = data.due_date ?? addDays(issueDate, data.due_in_days ?? user.default_due_days);
  if (dueDate < issueDate) throw new UserError('Due date cannot be before the issue date');

  const totals = price(priceLines(data.items, currency), currency, {
    taxRate: data.tax_rate ?? 0,
    discountMinor: toMinorSafe(data.discount ?? 0, currency),
  });

  const number = await db.tx(async (q) => {
    await lockUser(q, user.id);
    const client = await upsertClient(q, user.id, data.client);
    const num = await nextNumber(q, user.id);
    const inv = await q.one(
      `INSERT INTO invoices (user_id, client_id, number, public_id, currency, issue_date, due_date, tax_label, tax_rate,
                             discount_minor, subtotal_minor, tax_minor, total_minor, notes, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
      [
        user.id,
        client.id,
        num,
        randomId(12),
        currency,
        issueDate,
        dueDate,
        data.tax_label || 'Tax',
        totals.taxRate,
        totals.discountMinor,
        totals.subtotalMinor,
        totals.taxMinor,
        totals.totalMinor,
        data.notes ?? '',
        actor === 'claude' ? 'claude' : 'web',
      ],
    );
    await writeItems(q, inv.id, totals.lines);
    await logEvent(q, inv.id, 'created', actor, actor === 'claude' ? 'Drafted by Claude' : 'Created in Billable');
    return num;
  });
  return getInvoice(user, number);
}

export async function updateInvoice(user, number, patch, { actor = 'web' } = {}) {
  const data = parseInput(updateInvoiceInput, patch);
  const saved = await db.tx(async (q) => {
    const inv = await findOwned(q, user.id, number, { forUpdate: true });
    if (!EDITABLE.has(inv.status)) {
      throw new UserError(`Invoice ${inv.number} is ${inv.status} and can't be edited. Set it back to draft first.`, 409);
    }
    const currency = data.currency ?? inv.currency;
    const issueDate = data.issue_date ?? inv.issue_date;
    let dueDate = data.due_date ?? inv.due_date;
    if (data.due_in_days !== undefined && !data.due_date) dueDate = addDays(issueDate, data.due_in_days);
    if (dueDate < issueDate) throw new UserError('Due date cannot be before the issue date');

    // New items if given, otherwise the stored ones (re-priced if the currency changed).
    let lines;
    if (data.items) {
      lines = priceLines(data.items, currency);
    } else {
      const rows = await q.query('SELECT * FROM invoice_items WHERE invoice_id = $1 ORDER BY position', [inv.id]);
      lines = rows.map((r) => ({
        description: r.description,
        quantity: Number(r.quantity),
        unitPriceMinor: reprice(r.unit_price_minor, inv.currency, currency),
      }));
    }
    const discountMinor =
      data.discount !== undefined ? toMinorSafe(data.discount, currency) : reprice(inv.discount_minor, inv.currency, currency);
    const totals = price(lines, currency, { taxRate: data.tax_rate ?? Number(inv.tax_rate), discountMinor });

    const clientId = data.client ? (await upsertClient(q, user.id, data.client)).id : inv.client_id;

    await q.query(
      `UPDATE invoices SET client_id=$2, currency=$3, issue_date=$4, due_date=$5, tax_label=$6, tax_rate=$7,
              discount_minor=$8, subtotal_minor=$9, tax_minor=$10, total_minor=$11, notes=$12, updated_at=now()
        WHERE id=$1`,
      [
        inv.id,
        clientId,
        currency,
        issueDate,
        dueDate,
        data.tax_label === undefined ? inv.tax_label : data.tax_label || 'Tax',
        totals.taxRate,
        totals.discountMinor,
        totals.subtotalMinor,
        totals.taxMinor,
        totals.totalMinor,
        data.notes ?? inv.notes,
      ],
    );
    await writeItems(q, inv.id, totals.lines);
    const changed = Object.keys(data)
      .filter((k) => data[k] !== undefined)
      .join(', ');
    await logEvent(q, inv.id, 'edited', actor, actor === 'claude' ? `Claude updated ${changed}` : 'Edited in Billable');
    return inv.number;
  });
  return getInvoice(user, saved);
}

const STATUS_LABELS = { sent: 'Marked as sent', paid: 'Marked as paid', draft: 'Moved back to draft', void: 'Voided' };

export async function setStatus(user, number, status, { actor = 'web' } = {}) {
  if (!STATUSES.includes(status)) throw new UserError(`Status must be one of ${STATUSES.join(', ')}`);
  const saved = await db.tx(async (q) => {
    const inv = await findOwned(q, user.id, number, { forUpdate: true });
    if (inv.status === status) return inv.number;
    if (!TRANSITIONS[inv.status].includes(status)) {
      throw new UserError(
        `Can't move invoice ${inv.number} from ${inv.status} to ${status}. Allowed: ${TRANSITIONS[inv.status].join(', ')}`,
        409,
      );
    }
    await q.query(
      `UPDATE invoices SET status = $2::text,
              sent_at = CASE WHEN $2::text = 'sent' AND sent_at IS NULL THEN now() WHEN $2::text = 'draft' THEN NULL ELSE sent_at END,
              paid_at = CASE WHEN $2::text = 'paid' THEN now() ELSE NULL END,
              updated_at = now()
        WHERE id = $1`,
      [inv.id, status],
    );
    await logEvent(q, inv.id, status, actor, STATUS_LABELS[status]);
    return inv.number;
  });
  return getInvoice(user, saved);
}

export async function deleteInvoice(user, number) {
  await db.tx(async (q) => {
    const inv = await findOwned(q, user.id, number, { forUpdate: true });
    if (inv.status !== 'draft') throw new UserError('Only draft invoices can be deleted. Void it instead.', 409);
    await q.query('DELETE FROM invoices WHERE id = $1', [inv.id]);
  });
}

/** Called when someone other than the owner opens the public link. */
export async function recordView(publicId) {
  await db.tx(async (q) => {
    const inv = await q.one(
      `UPDATE invoices SET view_count = view_count + 1, first_viewed_at = COALESCE(first_viewed_at, now())
        WHERE public_id = $1 RETURNING id, view_count`,
      [String(publicId)],
    );
    if (inv?.view_count === 1) await logEvent(q, inv.id, 'viewed', 'client', 'Client opened the invoice');
  });
}

/* ------------------------------------------------------------------ *
 * Queries
 * ------------------------------------------------------------------ */

/** Shape an invoice for the UI and for Claude. Money appears both raw and formatted. No internal ids. */
function present(inv, items, client, events = []) {
  const cur = inv.currency;
  const m = (minor) => fromMinor(minor, cur);
  return {
    number: inv.number,
    status: inv.status,
    display_status: displayStatus(inv),
    source: inv.source,
    client: { name: client.name, email: client.email, address: client.address },
    currency: cur,
    issue_date: inv.issue_date,
    due_date: inv.due_date,
    items: items.map((it) => ({
      description: it.description,
      quantity: Number(it.quantity),
      unit_price: m(it.unit_price_minor),
      amount: m(it.amount_minor),
      unit_price_formatted: formatMoney(it.unit_price_minor, cur),
      amount_formatted: formatMoney(it.amount_minor, cur),
    })),
    subtotal: m(inv.subtotal_minor),
    discount: m(inv.discount_minor),
    tax_label: inv.tax_label,
    tax_rate: Number(inv.tax_rate),
    tax: m(inv.tax_minor),
    total: m(inv.total_minor),
    subtotal_formatted: formatMoney(inv.subtotal_minor, cur),
    discount_formatted: formatMoney(inv.discount_minor, cur),
    tax_formatted: formatMoney(inv.tax_minor, cur),
    total_formatted: formatMoney(inv.total_minor, cur),
    notes: inv.notes,
    sent_at: inv.sent_at,
    paid_at: inv.paid_at,
    first_viewed_at: inv.first_viewed_at,
    view_count: inv.view_count,
    created_at: inv.created_at,
    updated_at: inv.updated_at,
    public_url: publicUrl(inv),
    edit_url: editUrl(inv),
    events: events.map((e) => ({ kind: e.kind, actor: e.actor, detail: e.detail, at: e.created_at })),
  };
}

async function hydrate(inv) {
  const [items, client, events] = await Promise.all([
    db.query('SELECT * FROM invoice_items WHERE invoice_id = $1 ORDER BY position', [inv.id]),
    db.one('SELECT * FROM clients WHERE id = $1 AND user_id = $2', [inv.client_id, inv.user_id]),
    db.query('SELECT * FROM invoice_events WHERE invoice_id = $1 ORDER BY created_at DESC, id DESC', [inv.id]),
  ]);
  return present(inv, items, client, events);
}

export async function getInvoice(user, number) {
  return hydrate(await findOwned(db, user.id, number));
}

/** Invoice behind a public link, with the owner's id (to detect owner previews) and the business details it prints. */
export async function getPublicInvoice(publicId) {
  const inv = await db.one('SELECT * FROM invoices WHERE public_id = $1', [String(publicId).slice(0, 64)]);
  if (!inv) return null;
  const owner = await db.one(
    `SELECT id, name, business_name, business_email, business_address, tax_id, payment_instructions
       FROM users WHERE id = $1`,
    [inv.user_id],
  );
  return { invoice: await hydrate(inv), owner };
}

export async function listInvoices(user, { status = 'all', client, limit = 100 } = {}) {
  if (!LIST_FILTERS.includes(status)) throw new UserError(`Status filter must be one of ${LIST_FILTERS.join(', ')}`);
  const where = ['i.user_id = $1'];
  const params = [user.id];
  if (status === 'overdue') {
    params.push(today());
    where.push(`i.status = 'sent' AND i.due_date < $${params.length}`);
  } else if (status !== 'all') {
    params.push(status);
    where.push(`i.status = $${params.length}`);
  }
  if (client) {
    params.push(likePattern(client));
    where.push(`c.name ILIKE $${params.length}`);
  }
  params.push(Math.min(Math.max(Number(limit) || 100, 1), 500));
  const rows = await db.query(
    `SELECT i.*, c.name AS client_name, c.email AS client_email
       FROM invoices i JOIN clients c ON c.id = i.client_id
      WHERE ${where.join(' AND ')}
      ORDER BY i.created_at DESC, i.id DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows.map((r) => ({
    number: r.number,
    client: r.client_name,
    client_email: r.client_email,
    status: r.status,
    display_status: displayStatus(r),
    currency: r.currency,
    total: fromMinor(r.total_minor, r.currency),
    total_formatted: formatMoney(r.total_minor, r.currency),
    issue_date: r.issue_date,
    due_date: r.due_date,
    source: r.source,
    viewed: r.view_count > 0,
    public_url: publicUrl(r),
    edit_url: editUrl(r),
  }));
}

/** Dashboard / overview numbers, grouped by currency so we never add INR to USD. */
export async function summarize(user) {
  const rows = await db.query(
    `SELECT currency,
            COUNT(*) FILTER (WHERE status = 'draft')                                AS drafts,
            COUNT(*) FILTER (WHERE status = 'sent')                                 AS open_count,
            COALESCE(SUM(total_minor) FILTER (WHERE status = 'sent'), 0)            AS outstanding,
            COUNT(*) FILTER (WHERE status = 'sent' AND due_date < $2)               AS overdue_count,
            COALESCE(SUM(total_minor) FILTER (WHERE status = 'sent' AND due_date < $2), 0) AS overdue,
            COALESCE(SUM(total_minor) FILTER (WHERE status = 'paid' AND (paid_at AT TIME ZONE $3) >= $4::date), 0) AS paid_this_month,
            COALESCE(SUM(total_minor) FILTER (WHERE status = 'paid'), 0)            AS paid_all_time,
            COUNT(*)                                                                AS invoice_count
       FROM invoices WHERE user_id = $1 GROUP BY currency ORDER BY currency`,
    [user.id, today(), config.timezone, `${today().slice(0, 7)}-01`],
  );
  return {
    invoice_count: rows.reduce((n, r) => n + Number(r.invoice_count), 0),
    by_currency: rows.map((r) => ({
      currency: r.currency,
      drafts: Number(r.drafts),
      open_invoices: Number(r.open_count),
      outstanding: formatMoney(Number(r.outstanding), r.currency),
      overdue_invoices: Number(r.overdue_count),
      overdue: formatMoney(Number(r.overdue), r.currency),
      paid_this_month: formatMoney(Number(r.paid_this_month), r.currency),
      paid_all_time: formatMoney(Number(r.paid_all_time), r.currency),
    })),
  };
}

export async function listClients(user, { search } = {}) {
  const params = [user.id];
  let filter = '';
  if (search) {
    params.push(likePattern(search));
    filter = 'AND c.name ILIKE $2';
  }
  const rows = await db.query(
    `SELECT c.*, COUNT(i.id)::int AS invoice_count,
            MAX(i.currency) AS currency,
            COALESCE(SUM(i.total_minor) FILTER (WHERE i.status = 'sent'), 0) AS outstanding_minor,
            COALESCE(SUM(i.total_minor) FILTER (WHERE i.status = 'paid'), 0) AS paid_minor,
            COUNT(DISTINCT i.currency)::int AS currency_count
       FROM clients c LEFT JOIN invoices i ON i.client_id = c.id AND i.user_id = c.user_id
      WHERE c.user_id = $1 ${filter}
      GROUP BY c.id ORDER BY lower(c.name)`,
    params,
  );
  return rows.map((r) => {
    const cur = r.currency || user.default_currency;
    const fmt = (v) => (r.currency_count > 1 ? 'Mixed currencies' : formatMoney(Number(v), cur));
    return {
      name: r.name,
      email: r.email,
      address: r.address,
      invoice_count: r.invoice_count,
      outstanding: fmt(r.outstanding_minor),
      paid: fmt(r.paid_minor),
    };
  });
}
