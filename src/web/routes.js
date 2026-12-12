import express from 'express';
import cookieSession from 'cookie-session';
import { rateLimit } from 'express-rate-limit';
import { config } from '../config.js';
import { CURRENCIES, formatMoney } from '../lib/money.js';
import { formatDate, timeAgo, today, addDays } from '../lib/util.js';
import { createUser, authenticate, getUserById, updateProfile, rotateMcpToken } from '../services/users.js';
import {
  createInvoice,
  updateInvoice,
  getInvoice,
  getPublicInvoice,
  listInvoices,
  setStatus,
  deleteInvoice,
  summarize,
  listClients,
  recordView,
} from '../services/invoices.js';
import { DEMO_EMAIL, DEMO_PASSWORD } from '../db/seed.js';

const mcpUrlFor = (user) => `${config.appUrl}/mcp/${user.mcp_token}`;

/** Forward async errors to the error handler. */
const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const APP_HOST = new URL(config.appUrl).host;

/**
 * CSRF defence on top of SameSite=Lax cookies: reject form posts whose Origin (or Referer)
 * is another site. Accepts the Host header and the configured public host, so it also works
 * behind Render's proxy. Requests with neither header (non-browser clients) carry no cookie
 * from a victim's browser, so they are allowed.
 */
function sameOrigin(req, res, next) {
  if (req.method !== 'POST') return next();
  const origin = req.get('origin') || req.get('referer');
  if (!origin) return next();
  try {
    const host = new URL(origin).host;
    if (host === req.get('host') || host === APP_HOST) return next();
  } catch {
    /* "null" or malformed origin: block */
  }
  return res.status(403).render('error', { title: 'Request blocked', message: 'This form was submitted from another site.', user: null });
}

/** Only redirect to our own app pages after login (no //evil.com, /\evil.com or absolute URLs). */
const safeNext = (next) => (typeof next === 'string' && /^\/app(?:[/?#]|$)/.test(next) && !next.includes('\\') ? next : '/app');

/** Link-preview bots (WhatsApp, Slack, ...) fetch the page when a link is pasted; they are not the client viewing it. */
const PREVIEW_BOT = /bot|crawler|spider|preview|facebookexternalhit|whatsapp|telegram|slack|discord|skype|embedly|curl|wget|headless/i;

function requireUser(req, res, next) {
  if (req.user) return next();
  return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
}

function flash(req, type, message) {
  req.session.flash = { type, message };
}

/** Convert the editor's form fields into the service input shape. */
function formToInput(body) {
  const rawItems = Array.isArray(body.items) ? body.items : Object.values(body.items || {});
  const items = rawItems
    .filter((it) => it && (String(it.description || '').trim() || String(it.unit_price || '').trim()))
    .map((it) => ({
      description: it.description,
      quantity: it.quantity === '' ? 1 : it.quantity,
      unit_price: it.unit_price === '' ? 0 : it.unit_price,
    }));
  return {
    client: { name: body.client_name, email: body.client_email || '', address: body.client_address || '' },
    items,
    currency: body.currency,
    issue_date: body.issue_date || undefined,
    due_date: body.due_date || undefined,
    tax_label: body.tax_label ?? '',
    tax_rate: body.tax_rate === '' ? 0 : body.tax_rate,
    discount: body.discount === '' ? 0 : body.discount,
    notes: body.notes ?? '',
  };
}

/** Shape submitted form data like a stored invoice, so the editor can re-render after an error. */
function formAsInvoice(body, base = {}) {
  const input = formToInput(body);
  return {
    ...base,
    client: input.client,
    items: input.items.length ? input.items : [{ description: '', quantity: 1, unit_price: '' }],
    currency: input.currency,
    issue_date: input.issue_date,
    due_date: input.due_date,
    tax_label: input.tax_label,
    tax_rate: input.tax_rate,
    discount: input.discount,
    notes: input.notes,
  };
}

export function webRouter() {
  const r = express.Router();

  r.use(
    cookieSession({
      name: 'billable_session',
      keys: [config.sessionSecret],
      maxAge: 30 * 24 * 60 * 60 * 1000,
      httpOnly: true,
      sameSite: 'lax',
      secure: config.isProd,
    }),
  );
  r.use(express.urlencoded({ extended: true, limit: '200kb' }));
  r.use(sameOrigin);

  // Load the signed-in user and shared view helpers.
  r.use(
    h(async (req, res, next) => {
      req.user = req.session?.userId ? await getUserById(req.session.userId) : null;
      if (req.session?.userId && !req.user) req.session = null;
      res.locals.user = req.user;
      res.locals.flash = req.session?.flash;
      if (req.session) delete req.session.flash;
      Object.assign(res.locals, { formatMoney, formatDate, timeAgo, CURRENCIES, appUrl: config.appUrl, path: req.path });
      next();
    }),
  );

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (req, res) =>
      res.status(429).render('error', { title: 'Too many attempts', message: 'Please wait a few minutes and try again.', user: null }),
  });

  /* ---------------------------- Public ---------------------------- */

  r.get('/', (req, res) =>
    res.render('landing', { title: 'Billable — invoices your Claude writes', demo: { email: DEMO_EMAIL, password: DEMO_PASSWORD } }),
  );

  r.get('/signup', (req, res) =>
    req.user ? res.redirect('/app') : res.render('auth', { mode: 'signup', title: 'Create account', values: {} }),
  );
  r.post(
    '/signup',
    authLimiter,
    h(async (req, res) => {
      try {
        const user = await createUser(req.body);
        req.session.userId = user.id;
        flash(req, 'success', 'Welcome to Billable! Connect Claude below to start creating invoices.');
        res.redirect('/app/settings#connect');
      } catch (err) {
        if (!err.expose) throw err;
        res.status(400).render('auth', { mode: 'signup', title: 'Create account', error: err.message, values: req.body });
      }
    }),
  );

  r.get('/login', (req, res) =>
    req.user ? res.redirect('/app') : res.render('auth', { mode: 'login', title: 'Log in', values: {}, next: safeNext(req.query.next) }),
  );
  r.post(
    '/login',
    authLimiter,
    h(async (req, res) => {
      const user = await authenticate(req.body.email, req.body.password);
      if (!user) {
        return res.status(401).render('auth', {
          mode: 'login',
          title: 'Log in',
          error: 'Incorrect email or password',
          values: { email: req.body.email },
          next: safeNext(req.body.next),
        });
      }
      req.session.userId = user.id;
      res.redirect(safeNext(req.body.next));
    }),
  );

  r.post('/logout', (req, res) => {
    req.session = null;
    res.redirect('/');
  });

  r.get(
    '/i/:publicId',
    h(async (req, res) => {
      const found = await getPublicInvoice(req.params.publicId);
      if (!found)
        return res
          .status(404)
          .render('error', { title: 'Invoice not found', message: 'This invoice link is invalid or has been removed.' });
      const { invoice, owner } = found;
      const isOwner = req.user?.id === owner.id;
      if (invoice.status === 'draft' && !isOwner) {
        return res.status(404).render('error', { title: 'Invoice not available', message: 'This invoice has not been issued yet.' });
      }
      // Owner previews, HEAD requests and link-preview bots are not the client opening the invoice.
      if (!isOwner && req.method === 'GET' && !PREVIEW_BOT.test(req.get('user-agent') || '')) await recordView(req.params.publicId);
      res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'private, no-store' });
      res.render('public-invoice', {
        title: `Invoice ${invoice.number} from ${owner.business_name || owner.name}`,
        invoice,
        owner,
        isOwner,
      });
    }),
  );

  /* ---------------------------- App ------------------------------- */

  r.use('/app', requireUser);

  r.get(
    '/app',
    h(async (req, res) => {
      const status = ['draft', 'sent', 'overdue', 'paid', 'void'].includes(req.query.status) ? req.query.status : 'all';
      const client = typeof req.query.client === 'string' ? req.query.client.slice(0, 200) : '';
      const [invoices, summary] = await Promise.all([listInvoices(req.user, { status, client }), summarize(req.user)]);
      res.render('dashboard', { title: 'Invoices', invoices, summary, status, client });
    }),
  );

  r.get('/app/invoices/new', (req, res) => {
    const issue = today();
    res.render('editor', {
      title: 'New invoice',
      isNew: true,
      invoice: {
        client: { name: '', email: '', address: '' },
        items: [{ description: '', quantity: 1, unit_price: '' }],
        currency: req.user.default_currency,
        issue_date: issue,
        due_date: addDays(issue, req.user.default_due_days),
        tax_label: 'GST',
        tax_rate: 0,
        discount: 0,
        notes: '',
        status: 'draft',
      },
    });
  });

  r.post(
    '/app/invoices',
    h(async (req, res) => {
      try {
        const inv = await createInvoice(req.user, formToInput(req.body), { actor: 'web' });
        flash(req, 'success', `${inv.number} created as a draft.`);
        res.redirect(`/app/invoices/${encodeURIComponent(inv.number)}`);
      } catch (err) {
        if (!err.expose) throw err;
        res.status(400).render('editor', {
          title: 'New invoice',
          isNew: true,
          error: err.message,
          invoice: formAsInvoice(req.body, { status: 'draft' }),
        });
      }
    }),
  );

  r.get(
    '/app/invoices/:number',
    h(async (req, res) => {
      const invoice = await getInvoice(req.user, req.params.number);
      res.render('editor', { title: invoice.number, isNew: false, invoice });
    }),
  );

  r.post(
    '/app/invoices/:number',
    h(async (req, res) => {
      try {
        const inv = await updateInvoice(req.user, req.params.number, formToInput(req.body), { actor: 'web' });
        flash(req, 'success', 'Changes saved.');
        res.redirect(`/app/invoices/${encodeURIComponent(inv.number)}`);
      } catch (err) {
        if (!err.expose) throw err;
        const current = await getInvoice(req.user, req.params.number);
        res
          .status(err.status || 400)
          .render('editor', { title: current.number, isNew: false, error: err.message, invoice: formAsInvoice(req.body, current) });
      }
    }),
  );

  r.post(
    '/app/invoices/:number/status',
    h(async (req, res) => {
      try {
        const inv = await setStatus(req.user, req.params.number, req.body.status, { actor: 'web' });
        const msg = {
          sent: 'Marked as sent. Share the client link below.',
          paid: 'Marked as paid. Nice!',
          draft: 'Moved back to draft.',
          void: 'Invoice voided.',
        };
        flash(req, 'success', msg[inv.status]);
      } catch (err) {
        if (!err.expose) throw err;
        flash(req, 'error', err.message);
      }
      res.redirect(`/app/invoices/${encodeURIComponent(req.params.number)}`);
    }),
  );

  r.post(
    '/app/invoices/:number/delete',
    h(async (req, res) => {
      try {
        await deleteInvoice(req.user, req.params.number);
        flash(req, 'success', `${req.params.number} deleted.`);
        res.redirect('/app');
      } catch (err) {
        if (!err.expose) throw err;
        flash(req, 'error', err.message);
        res.redirect(`/app/invoices/${encodeURIComponent(req.params.number)}`);
      }
    }),
  );

  r.get(
    '/app/clients',
    h(async (req, res) => {
      res.render('clients', { title: 'Clients', clients: await listClients(req.user) });
    }),
  );

  r.get('/app/settings', (req, res) => res.render('settings', { title: 'Settings', mcpUrl: mcpUrlFor(req.user), values: req.user }));

  r.post(
    '/app/settings',
    h(async (req, res) => {
      try {
        await updateProfile(req.user, {
          name: req.body.name,
          business_name: req.body.business_name,
          business_email: req.body.business_email,
          business_address: req.body.business_address,
          tax_id: req.body.tax_id,
          default_currency: req.body.default_currency,
          default_due_days: req.body.default_due_days,
          payment_instructions: req.body.payment_instructions,
        });
        flash(req, 'success', 'Business profile saved.');
        res.redirect('/app/settings');
      } catch (err) {
        if (!err.expose) throw err;
        res
          .status(400)
          .render('settings', { title: 'Settings', mcpUrl: mcpUrlFor(req.user), values: { ...req.user, ...req.body }, error: err.message });
      }
    }),
  );

  r.post(
    '/app/settings/rotate-token',
    h(async (req, res) => {
      if (req.user.email === DEMO_EMAIL) {
        flash(req, 'error', 'The connector URL of the shared demo account cannot be regenerated.');
        return res.redirect('/app/settings#connect');
      }
      await rotateMcpToken(req.user);
      flash(req, 'success', 'New connector URL generated. Update it in Claude: the old one no longer works.');
      res.redirect('/app/settings#connect');
    }),
  );

  return r;
}
