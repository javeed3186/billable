// End-to-end: the real app on an in-memory Postgres, driven through the official
// MCP client exactly as Claude would, then checked through the web UI.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { startApp, mcpClient, createUser, login, postForm, rawMcp, local, db } from './helpers.js';

let app, base, user, client, call;

before(async () => {
  app = await startApp();
  base = app.base;
  user = await createUser({ name: 'Test Freelancer', email: 'test@example.com', password: 'password123' });
  ({ client, call } = await mcpClient(base, user.mcp_token));
});

after(async () => {
  await client?.close();
  await app?.close();
});

/* ----------------------------- MCP protocol ----------------------------- */

test('MCP: rejects an invalid connector token with 401 + WWW-Authenticate', async () => {
  const res = await rawMcp(base, '/mcp/bk_wrong', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate'), /^Bearer/);
  const body = await res.json();
  assert.equal(body.jsonrpc, '2.0');
  assert.ok(body.error.message);
});

test('MCP: Bearer header works as an alternative to the token in the URL', async () => {
  const init = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'curl', version: '1' } },
  };
  const ok = await rawMcp(base, '/mcp', init, { authorization: `Bearer ${user.mcp_token}` });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).result.serverInfo.name, 'billable');
  assert.equal(ok.headers.get('mcp-session-id'), null, 'stateless: no session id');
  assert.equal((await rawMcp(base, '/mcp', init)).status, 401);
});

test('MCP: malformed JSON gets a JSON-RPC parse error, not an HTML page', async () => {
  const res = await rawMcp(base, `/mcp/${user.mcp_token}`, '{not json');
  assert.equal(res.status, 400);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.equal((await res.json()).error.code, -32700);
});

test('MCP: GET and DELETE return 405 with Allow: POST', async () => {
  for (const method of ['GET', 'DELETE']) {
    const res = await fetch(`${base}/mcp/${user.mcp_token}`, { method });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get('allow'), 'POST');
    assert.equal((await res.json()).jsonrpc, '2.0');
  }
});

test('MCP: OAuth discovery probes get clean JSON 404s', async () => {
  for (const path of [
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-authorization-server',
    `/.well-known/oauth-protected-resource/mcp/${user.mcp_token}`,
  ]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 404, path);
    assert.match(res.headers.get('content-type'), /application\/json/);
  }
});

test('MCP: exposes the invoice tools with annotations and documented schemas', async () => {
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(byName).sort(), [
    'create_invoice',
    'get_account_overview',
    'get_invoice',
    'list_clients',
    'list_invoices',
    'set_invoice_status',
    'update_business_profile',
    'update_invoice',
  ]);
  for (const t of tools) {
    assert.ok(t.description.length > 20, `${t.name} has a description`);
    assert.equal(typeof t.annotations.readOnlyHint, 'boolean', `${t.name} has readOnlyHint`);
  }
  assert.equal(byName.update_invoice.annotations.destructiveHint, true);
  const create = byName.create_invoice.inputSchema;
  assert.deepEqual(create.required.sort(), ['client', 'items']);
  assert.equal(create.properties.issue_date.pattern, '^\\d{4}-\\d{2}-\\d{2}$');
  assert.equal(create.properties.items.maxItems, 100);
  assert.ok(create.properties.currency.enum.includes('JPY'));
});

/* ----------------------------- Invoice lifecycle ----------------------------- */

test('MCP: full invoice lifecycle driven by Claude', async () => {
  const profile = await call('update_business_profile', {
    business_name: 'Test Studio',
    tax_id: 'GSTIN 29TEST',
    payment_instructions: 'UPI: test@upi',
  });
  assert.equal(profile.data.business_profile.business_name, 'Test Studio');

  const created = await call('create_invoice', {
    client: { name: 'Kettle & Co', email: 'owner@kettle.in' },
    items: [
      { description: 'Menu redesign', unit_price: 18000 },
      { description: 'Instagram templates', quantity: 12, unit_price: 750 },
    ],
    tax_label: 'GST',
    tax_rate: 18,
    due_in_days: 14,
    notes: 'Thanks!',
  });
  assert.ok(!created.isError, created.text);
  const inv = created.data;
  assert.equal(inv.number, 'INV-0001');
  assert.equal(inv.status, 'draft');
  assert.equal(inv.source, 'claude');
  assert.equal(inv.total, 31860);
  assert.equal(inv.total_formatted, '₹31,860.00');
  assert.match(inv.public_url, /\/i\/[\w-]+$/);

  // Claude edits: add a discount and replace items.
  const updated = await call('update_invoice', {
    invoice: 'INV-0001',
    discount: 1000,
    items: [
      { description: 'Menu redesign', unit_price: 18000 },
      { description: 'Instagram templates', quantity: 10, unit_price: 750 },
    ],
  });
  assert.equal(updated.data.subtotal, 25500);
  assert.equal(updated.data.tax, 4410); // 18% of 24,500
  assert.equal(updated.data.total, 28910);

  // Short references work too.
  const fetched = await call('get_invoice', { invoice: '1' });
  assert.equal(fetched.data.number, 'INV-0001');

  const sent = await call('set_invoice_status', { invoice: 'INV-0001', status: 'sent' });
  assert.equal(sent.data.status, 'sent');
  assert.ok(sent.data.sent_at);

  const paid = await call('set_invoice_status', { invoice: 'INV-0001', status: 'paid' });
  assert.equal(paid.data.status, 'paid');

  // Paid invoices are locked.
  const locked = await call('update_invoice', { invoice: 'INV-0001', notes: 'nope' });
  assert.equal(locked.isError, true);
  assert.match(locked.text, /paid and can't be edited/);

  const list = await call('list_invoices', { status: 'paid' });
  assert.equal(list.data.count, 1);

  const clients = await call('list_clients');
  assert.equal(clients.data.clients[0].name, 'Kettle & Co');

  const overview = await call('get_account_overview');
  assert.equal(overview.data.summary.by_currency[0].paid_all_time, '₹28,910.00');
  assert.equal(overview.data.summary.by_currency[0].paid_this_month, '₹28,910.00');
});

test('MCP: validation errors come back as readable tool errors', async () => {
  const bad = await call('create_invoice', { client: { name: 'X' }, items: [], currency: 'INR' });
  assert.equal(bad.isError, true);
  const badStatus = await call('set_invoice_status', { invoice: 'INV-9999', status: 'paid' });
  assert.equal(badStatus.isError, true);
  assert.match(badStatus.text, /not found/);
  const wrongType = await call('create_invoice', { client: { name: 'X' }, items: 'one logo' });
  assert.equal(wrongType.isError, true);
});

test('MCP: impossible dates and due-before-issue are rejected', async () => {
  const feb31 = await call('create_invoice', {
    client: { name: 'Dates' },
    items: [{ description: 'Work', unit_price: 1 }],
    issue_date: '2026-02-31',
  });
  assert.equal(feb31.isError, true);
  assert.match(feb31.text, /does not exist/);
  const backwards = await call('create_invoice', {
    client: { name: 'Dates' },
    items: [{ description: 'Work', unit_price: 1 }],
    issue_date: '2026-03-10',
    due_date: '2026-03-01',
  });
  assert.equal(backwards.isError, true);
  assert.match(backwards.text, /Due date cannot be before the issue date/);
});

test('MCP: an oversized total is a clear tool error, not "unexpected error"', async () => {
  const huge = await call('create_invoice', {
    client: { name: 'Big Co' },
    items: [{ description: 'Everything', quantity: 1_000_000, unit_price: 10_000_000 }],
  });
  assert.equal(huge.isError, true);
  assert.match(huge.text, /too large/);
});

test('MCP: overdue invoices are reported', async () => {
  const r = await call('create_invoice', {
    client: { name: 'Late Payer' },
    items: [{ description: 'Work', unit_price: 100 }],
    issue_date: '2026-01-01',
    due_date: '2026-01-15',
    currency: 'USD',
  });
  await call('set_invoice_status', { invoice: r.data.number, status: 'sent' });
  const overdue = await call('list_invoices', { status: 'overdue' });
  assert.equal(overdue.data.invoices[0].display_status, 'overdue');
  assert.equal(overdue.data.invoices[0].number, r.data.number);
});

test('Status machine: only allowed transitions; void and paid invoices are locked', async () => {
  const { data: inv } = await call('create_invoice', { client: { name: 'Status Co' }, items: [{ description: 'Work', unit_price: 10 }] });
  const skip = await call('set_invoice_status', { invoice: inv.number, status: 'paid' });
  assert.equal(skip.isError, true);
  assert.match(skip.text, /from draft to paid/);

  assert.equal((await call('set_invoice_status', { invoice: inv.number, status: 'void' })).data.status, 'void');
  assert.match((await call('update_invoice', { invoice: inv.number, notes: 'x' })).text, /void and can't be edited/);
  const restored = await call('set_invoice_status', { invoice: inv.number, status: 'draft' });
  assert.equal(restored.data.status, 'draft');
  assert.equal(restored.data.sent_at, null);

  // Setting the current status again is a no-op, not an error (idempotent).
  assert.equal((await call('set_invoice_status', { invoice: inv.number, status: 'draft' })).isError, undefined);
});

test('Numbering: concurrent creates get unique, consecutive numbers', async () => {
  const before = (await call('list_invoices', { limit: 200 })).data.count;
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      call('create_invoice', { client: { name: 'Parallel Co' }, items: [{ description: `Job ${i}`, unit_price: 10 }] }),
    ),
  );
  assert.ok(
    results.every((r) => !r.isError),
    results.map((r) => r.text).join('\n'),
  );
  const numbers = results.map((r) => Number(r.data.number.slice(4))).sort((a, b) => a - b);
  assert.equal(new Set(numbers).size, 8);
  assert.equal(numbers[7] - numbers[0], 7);
  assert.equal((await call('list_invoices', { limit: 200 })).data.count, before + 8);
});

test('Money: a 3-decimal tax rate gives the same total after a reload', async () => {
  const { data: inv } = await call('create_invoice', {
    client: { name: 'Rate Co' },
    items: [{ description: 'Work', unit_price: 10000 }],
    tax_rate: 18.1234,
  });
  assert.equal(inv.tax_rate, 18.123);
  const touched = await call('update_invoice', { invoice: inv.number, notes: 'unrelated edit' });
  assert.equal(touched.data.total, inv.total);
  assert.equal(touched.data.total, 11812.3);
});

test('Money: changing currency re-prices existing lines (INR -> JPY -> USD)', async () => {
  const { data: inv } = await call('create_invoice', {
    client: { name: 'Currency Co' },
    items: [{ description: 'Work', quantity: 2, unit_price: 1000.5 }],
    discount: 0.5,
    currency: 'INR',
  });
  assert.equal(inv.total, 2000.5);
  const jpy = (await call('update_invoice', { invoice: inv.number, currency: 'JPY' })).data;
  assert.equal(jpy.currency, 'JPY');
  assert.equal(jpy.items[0].unit_price, 1001); // JPY has no decimals: 1000.50 -> 1001
  assert.equal(jpy.discount, 1);
  assert.equal(jpy.total, 2001); // 2 x 1001 - 1
  assert.equal(jpy.total_formatted, '¥2,001');
  const usd = (await call('update_invoice', { invoice: inv.number, currency: 'USD' })).data;
  assert.equal(usd.items[0].unit_price, 1001);
  assert.equal(usd.total_formatted, '$2,001.00');
});

test('MCP: an empty tax_label falls back to "Tax" on update as on create', async () => {
  const { data: inv } = await call('create_invoice', {
    client: { name: 'Label Co' },
    items: [{ description: 'Work', unit_price: 1 }],
    tax_label: '',
  });
  assert.equal(inv.tax_label, 'Tax');
  assert.equal((await call('update_invoice', { invoice: inv.number, tax_label: '' })).data.tax_label, 'Tax');
});

test('MCP: client search treats % and _ literally', async () => {
  await call('create_invoice', { client: { name: '100% Design' }, items: [{ description: 'Work', unit_price: 1 }] });
  assert.equal((await call('list_invoices', { client: '100%' })).data.count, 1);
  assert.equal((await call('list_invoices', { client: '%' })).data.count, 1);
  assert.equal((await call('list_clients', { search: '_' })).data.clients.length, 0);
});

test('MCP: tool results never leak secrets or internal ids', async () => {
  const { data: inv } = await call('create_invoice', { client: { name: 'Leak Check' }, items: [{ description: 'Work', unit_price: 1 }] });
  const outputs = [
    await call('get_account_overview'),
    await call('get_invoice', { invoice: inv.number }),
    await call('list_invoices'),
    await call('list_clients'),
    await call('update_business_profile', { tax_id: 'GSTIN X' }),
    await call('set_invoice_status', { invoice: inv.number, status: 'sent' }),
  ].map((r) => r.text);
  for (const text of outputs) {
    assert.ok(!text.includes(user.mcp_token), 'mcp_token leaked');
    assert.ok(!text.includes(user.password_hash), 'password hash leaked');
    for (const key of ['password_hash', 'mcp_token', '_raw', '"id"', 'user_id', 'client_id', 'public_id']) {
      assert.ok(!text.includes(key), `${key} leaked in ${text.slice(0, 80)}`);
    }
  }
});

/* ----------------------------- Web ----------------------------- */

test('Web: a person can log in, see the Claude invoice, edit it and the client can view it', async () => {
  const cookie = await login(base, 'test@example.com', 'password123');

  const dash = await (await fetch(`${base}/app`, { headers: { cookie } })).text();
  assert.match(dash, /INV-0001/);
  assert.match(dash, /Kettle &amp; Co/);

  // Create a draft from Claude, then edit it in the web editor.
  const draft = (
    await call('create_invoice', {
      client: { name: 'Acme', email: 'old@acme.in', address: 'Old street' },
      items: [{ description: 'Logo', unit_price: 5000 }],
    })
  ).data;
  const save = await postForm(base, `/app/invoices/${draft.number}`, cookie, {
    client_name: 'Acme',
    client_email: '',
    client_address: '',
    currency: 'INR',
    issue_date: draft.issue_date,
    due_date: draft.due_date,
    tax_label: 'GST',
    tax_rate: '18',
    discount: '0',
    notes: 'Edited by a human',
    'items[0][description]': 'Logo design',
    'items[0][quantity]': '1',
    'items[0][unit_price]': '6000',
    'items[1][description]': 'Business cards',
    'items[1][quantity]': '2',
    'items[1][unit_price]': '500',
  });
  assert.equal(save.status, 302);
  const after = (await call('get_invoice', { invoice: draft.number })).data;
  assert.equal(after.total, 8260); // (6000 + 1000) * 1.18
  assert.equal(after.items.length, 2);
  assert.equal(after.notes, 'Edited by a human');
  // Clearing client fields in the editor sticks (it used to silently keep the old values).
  assert.equal(after.client.email, '');
  assert.equal(after.client.address, '');
  assert.match(after.recent_activity[0], /Edited in Billable/);

  // Drafts are hidden from the public; once sent, the client can open them and views are tracked.
  assert.equal((await fetch(local(base, after.public_url))).status, 404);
  await call('set_invoice_status', { invoice: draft.number, status: 'sent' });
  const pub = await fetch(local(base, after.public_url));
  assert.equal(pub.status, 200);
  assert.match(pub.headers.get('x-robots-tag'), /noindex/);
  assert.match(pub.headers.get('cache-control'), /no-store/);
  assert.match(await pub.text(), /₹8,260\.00/);
  const viewed = (await call('get_invoice', { invoice: draft.number })).data;
  assert.equal(viewed.view_count, 1);
  assert.match(viewed.recent_activity[0], /Client opened/);
});

test('Web: a validation error re-renders the editor with what the user typed', async () => {
  const cookie = await login(base, 'test@example.com', 'password123');
  const res = await postForm(base, '/app/invoices', cookie, {
    client_name: 'Typed <Client>',
    currency: 'USD',
    issue_date: '2026-03-10',
    due_date: '2026-03-01',
    tax_label: 'VAT',
    tax_rate: '5',
    discount: '2',
    notes: 'Keep me',
    'items[0][description]': 'Typed line',
    'items[0][quantity]': '3',
    'items[0][unit_price]': '12.5',
  });
  assert.equal(res.status, 400);
  const html = await res.text();
  assert.match(html, /Due date cannot be before the issue date/);
  assert.match(html, /value="Typed &lt;Client&gt;"/); // kept and escaped
  assert.match(html, /value="Typed line"/);
  assert.match(html, /value="12.5"/);
  assert.match(html, /<option value="USD" selected>/);
  assert.match(html, />Keep me<\/textarea>/);
});

test('Web: locked invoices cannot be edited or deleted; drafts can be deleted', async () => {
  const cookie = await login(base, 'test@example.com', 'password123');
  const editor = await (await fetch(`${base}/app/invoices/INV-0001`, { headers: { cookie } })).text();
  assert.match(editor, /<fieldset disabled>/);
  assert.match(editor, /locked/);
  const edit = await postForm(base, '/app/invoices/INV-0001', cookie, {
    client_name: 'X',
    'items[0][description]': 'x',
    'items[0][unit_price]': '1',
  });
  assert.equal(edit.status, 409);
  const del = await postForm(base, '/app/invoices/INV-0001/delete', cookie, {});
  assert.equal(del.status, 302);
  assert.equal((await call('get_invoice', { invoice: 'INV-0001' })).data.status, 'paid');

  const { data: draft } = await call('create_invoice', { client: { name: 'Delete Me' }, items: [{ description: 'Work', unit_price: 1 }] });
  assert.equal((await postForm(base, `/app/invoices/${draft.number}/delete`, cookie, {})).status, 302);
  assert.match((await call('get_invoice', { invoice: draft.number })).text, /not found/);
});

test('Web: unknown invoice numbers render a 404 page', async () => {
  const cookie = await login(base, 'test@example.com', 'password123');
  const res = await fetch(`${base}/app/invoices/INV-9999`, { headers: { cookie } });
  assert.equal(res.status, 404);
  assert.match(await res.text(), /Not found/);
});

test('Demo seed runs once and builds a populated account', async () => {
  const { seedDemo, DEMO_EMAIL } = await import('../src/db/seed.js');
  assert.equal(await seedDemo(), true);
  assert.equal(await seedDemo(), false);
  const demo = await db.one('SELECT id FROM users WHERE email = $1', [DEMO_EMAIL]);
  const rows = await db.query('SELECT number, status FROM invoices WHERE user_id = $1 ORDER BY number', [demo.id]);
  assert.deepEqual(
    rows.map((r) => `${r.number}:${r.status}`),
    ['INV-0001:paid', 'INV-0002:sent', 'INV-0003:sent'],
  );
});

/* ----------------------------- No AI ----------------------------- */

test('No AI SDKs, keys or API calls anywhere in the app', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  for (const banned of [
    'openai',
    '@anthropic-ai/sdk',
    '@google/generative-ai',
    '@google/genai',
    'langchain',
    'ai',
    'cohere-ai',
    '@mistralai/mistralai',
  ]) {
    assert.ok(!deps.includes(banned), `${banned} must not be a dependency`);
  }
  const banned = /openai|@anthropic-ai|anthropic\.com|generativelanguage|ANTHROPIC_API_KEY|OPENAI_API_KEY|sk-ant-|api\.mistral/i;
  for (const dir of ['src', 'public', 'views']) {
    for (const entry of await readdir(new URL(`../${dir}/`, import.meta.url), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const text = await readFile(`${entry.parentPath}/${entry.name}`, 'utf8');
      assert.ok(!banned.test(text), `AI reference found in ${dir}/${entry.name}`);
    }
  }
});
