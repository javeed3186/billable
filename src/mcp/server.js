import express from 'express';
import { z } from 'zod';
import { rateLimit } from 'express-rate-limit';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { config } from '../config.js';
import { CURRENCIES } from '../lib/money.js';
import { getUserByMcpToken, getUserById, updateProfile, publicProfile, profileInput } from '../services/users.js';
import {
  createInvoice,
  updateInvoice,
  getInvoice,
  listInvoices,
  setStatus,
  summarize,
  listClients,
  invoiceFields,
  STATUSES,
  LIST_FILTERS,
} from '../services/invoices.js';

/*
 * Billable's MCP server.
 *
 * Billable contains no AI. The customer's own Claude does the reading and
 * writing (turning timesheets, emails or chat notes into structured line
 * items) and calls these tools. Billable stores, edits, hosts and tracks.
 *
 * Auth: each user gets a personal, revocable connector URL
 *   POST /mcp/<token>
 * (or POST /mcp with "Authorization: Bearer <token>").
 * Transport is stateless Streamable HTTP: a fresh server per request,
 * so it scales horizontally and survives restarts.
 */

const INSTRUCTIONS = `Billable is the user's invoicing app. Use it to create, update and track invoices for their freelance clients.
Workflow tips:
- Call get_account_overview first to learn the user's business name, default currency, tax setup and payment terms.
- When the user pastes timesheets, emails, chats or notes, extract clear line items (description, quantity, unit_price) and call create_invoice. Quantities can be hours (e.g. 7.5).
- Amounts are plain numbers in major units of the invoice currency (1499.50 means ₹1,499.50 for INR). Do NOT compute totals yourself; Billable calculates subtotal, discount, tax and total.
- Dates are YYYY-MM-DD.
- Invoices are created as drafts. Share the edit_url so the user can review, and the public_url is what their client opens. Only mark an invoice as sent or paid when the user says so.
- Refer to invoices by number, e.g. INV-0004.`;

const ok = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });

/** Wrap a handler: always reload the user (profile may have changed) and turn errors into tool errors. */
function tool(userId, fn) {
  return async (args) => {
    try {
      const user = await getUserById(userId);
      if (!user) return fail('This connector is no longer valid. Generate a new one in Billable settings.');
      return ok(await fn(user, args ?? {}));
    } catch (err) {
      if (err.expose) return fail(err.message);
      console.error('[mcp] tool error', err);
      return fail('Billable hit an unexpected error. Please try again.');
    }
  };
}

/** Invoice as returned to Claude: compact, with the five latest activity entries instead of the full log. */
const forClaude = ({ events, ...inv }) => ({
  ...inv,
  recent_activity: events.slice(0, 5).map((e) => `${new Date(e.at).toISOString()} ${e.detail}`),
});

/* Tool input schemas reuse the service schemas, so the limits Claude sees are the ones enforced. */
const f = invoiceFields;
const invoiceRef = z.string().trim().min(1).max(40).describe('Invoice number, e.g. "INV-0004" (just "4" also works)');
const currency = z.enum(CURRENCIES);
const invoiceShape = {
  client: f.client.describe('Who is being billed. Matched to an existing client by name (case-insensitive).'),
  items: f.items.describe('Line items. unit_price is in major units of the currency; quantity defaults to 1 and may have 3 decimals.'),
  currency: currency.optional().describe("ISO currency code. Defaults to the user's default currency."),
  issue_date: f.issue_date.describe('YYYY-MM-DD. Defaults to today.'),
  due_date: f.due_date.describe('YYYY-MM-DD, on or after the issue date. Overrides due_in_days.'),
  due_in_days: f.due_in_days.describe("Payment term in days from the issue date. Defaults to the user's standard term."),
  tax_label: f.tax_label.describe('e.g. "GST" or "VAT". Defaults to "Tax".'),
  tax_rate: f.tax_rate.describe('Percent applied after the discount, e.g. 18 for 18% GST. Default 0.'),
  discount: f.discount.describe('Flat discount in major units, capped at the subtotal. Default 0.'),
  notes: f.notes.describe('Message shown on the invoice, e.g. a thank-you note or project reference.'),
};

export function buildMcpServer(userId) {
  const server = new McpServer({ name: 'billable', title: 'Billable', version: '1.0.0' }, { instructions: INSTRUCTIONS });

  server.registerTool(
    'get_account_overview',
    {
      title: 'Get account overview',
      description:
        "Returns the user's business profile (name, default currency, payment terms, payment instructions) plus a money summary: outstanding, overdue and paid totals per currency. Call this before creating invoices.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    tool(userId, async (user) => ({
      business_profile: publicProfile(user),
      summary: await summarize(user),
      dashboard_url: `${config.appUrl}/app`,
      settings_url: `${config.appUrl}/app/settings`,
    })),
  );

  server.registerTool(
    'create_invoice',
    {
      title: 'Create invoice',
      description:
        'Create a new DRAFT invoice. Billable computes all totals, assigns the next invoice number, saves the client and returns an edit_url (for the user) and a public_url (for their client). New clients are created automatically by name.',
      inputSchema: invoiceShape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    tool(userId, async (user, args) => forClaude(await createInvoice(user, args, { actor: 'claude' }))),
  );

  server.registerTool(
    'update_invoice',
    {
      title: 'Update invoice',
      description:
        'Change a draft or sent invoice. Only pass the fields to change. Passing items REPLACES all line items, so include every line the invoice should have. Paid or void invoices are locked.',
      inputSchema: {
        invoice: invoiceRef,
        ...invoiceShape,
        client: f.client.optional().describe('Bill a different (or new) client, matched by name. Omitted fields keep their value.'),
        items: f.items.optional().describe('Replaces ALL line items. unit_price is in major units of the currency.'),
      },
      // Replacing line items overwrites data, so this is marked destructive.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    tool(userId, async (user, { invoice, ...patch }) => forClaude(await updateInvoice(user, invoice, patch, { actor: 'claude' }))),
  );

  server.registerTool(
    'get_invoice',
    {
      title: 'Get invoice',
      description: 'Full details of one invoice: line items, totals, status, whether the client has opened it, and recent activity.',
      inputSchema: { invoice: invoiceRef },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    tool(userId, async (user, { invoice }) => forClaude(await getInvoice(user, invoice))),
  );

  server.registerTool(
    'list_invoices',
    {
      title: 'List invoices',
      description: 'List invoices, newest first. Filter by status ("overdue" means sent and past the due date) and/or by client name.',
      inputSchema: {
        status: z.enum(LIST_FILTERS).optional().describe('Default "all".'),
        client: z.string().trim().max(200).optional().describe('Part of a client name.'),
        limit: z.number().int().min(1).max(200).optional().describe('Default 50.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    tool(userId, async (user, { status = 'all', client, limit = 50 }) => {
      const invoices = await listInvoices(user, { status, client, limit });
      return { count: invoices.length, invoices };
    }),
  );

  server.registerTool(
    'set_invoice_status',
    {
      title: 'Set invoice status',
      description:
        'Move an invoice through its lifecycle: draft -> sent -> paid, or void it. Allowed moves: draft->sent|void, sent->paid|draft|void, paid->sent (unpaid), void->draft. Use "sent" once the user has shared the invoice with the client, and "paid" when they confirm payment was received. Billable does not email anyone.',
      inputSchema: { invoice: invoiceRef, status: z.enum(STATUSES) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    tool(userId, async (user, { invoice, status }) => forClaude(await setStatus(user, invoice, status, { actor: 'claude' }))),
  );

  server.registerTool(
    'list_clients',
    {
      title: 'List clients',
      description: 'Clients with invoice counts, outstanding and paid amounts.',
      inputSchema: { search: z.string().trim().max(200).optional().describe('Part of a client name.') },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    tool(userId, async (user, { search }) => ({ clients: await listClients(user, { search }) })),
  );

  const p = profileInput.shape;
  server.registerTool(
    'update_business_profile',
    {
      title: 'Update business profile',
      description:
        'Update the details printed on every invoice: business name, address, email, tax ID (e.g. GSTIN), default currency, default payment term in days, and payment instructions (UPI ID, bank details). Only pass fields to change.',
      inputSchema: {
        business_name: p.business_name,
        business_email: p.business_email,
        business_address: p.business_address,
        tax_id: p.tax_id.describe('e.g. "GSTIN 29ABCDE1234F1Z5"'),
        default_currency: currency.optional(),
        default_due_days: p.default_due_days.describe('Default payment term in days.'),
        payment_instructions: p.payment_instructions.describe('Shown on unpaid invoices, e.g. UPI ID and bank details.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    tool(userId, async (user, args) => ({ business_profile: publicProfile(await updateProfile(user, args)) })),
  );

  return server;
}

/* ------------------------------------------------------------------ *
 * HTTP wiring
 * ------------------------------------------------------------------ */

const jsonRpcError = (res, status, code, message) => res.status(status).json({ jsonrpc: '2.0', error: { code, message }, id: null });

async function handle(req, res, token) {
  const user = token ? await getUserByMcpToken(token) : null;
  if (!user) {
    res.set('WWW-Authenticate', 'Bearer realm="billable", error="invalid_token"');
    return jsonRpcError(res, 401, -32001, 'Invalid or revoked Billable connector URL. Copy a fresh one from Settings.');
  }

  const server = buildMcpServer(user.id);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

export function mcpRouter() {
  const router = express.Router();
  const bearer = (req) => (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const run = (getToken) => async (req, res) => {
    try {
      await handle(req, res, getToken(req));
    } catch (err) {
      console.error('[mcp] request error', err);
      if (!res.headersSent) jsonRpcError(res, 500, -32603, 'Internal error');
    }
  };
  const notAllowed = (_req, res) => {
    res.set('Allow', 'POST');
    jsonRpcError(res, 405, -32000, 'Method not allowed. This server is stateless: use POST.');
  };
  // Generous for a person chatting with Claude, but stops a runaway client from hammering the DB.
  const limiter = rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res) => jsonRpcError(res, 429, -32000, 'Too many requests. Slow down and try again in a minute.'),
  });

  const paths = ['/mcp', '/mcp/:token'];
  router.post(paths, limiter, express.json({ limit: '1mb' }));
  router.post(
    '/mcp/:token',
    run((req) => req.params.token),
  );
  router.post('/mcp', run(bearer));
  router.all(paths, notAllowed);

  // Body-parser failures (malformed JSON, oversized body) must stay JSON-RPC, not the HTML error page.
  router.use(paths, (err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') return jsonRpcError(res, 400, -32700, 'Parse error: request body is not valid JSON');
    if (err.type === 'entity.too.large') return jsonRpcError(res, 413, -32600, 'Request body too large (max 1 MB)');
    console.error('[mcp] request error', err);
    return jsonRpcError(res, err.status || 500, -32603, 'Internal error');
  });
  return router;
}
