// Security checks against the real app: tenant isolation (IDOR), auth, CSRF,
// open redirects, public-link rules and input limits.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, mcpClient, createUser, login, postForm, local } from './helpers.js';

let app, base, alice, bob, aliceMcp, bobMcp, aliceInvoice;

before(async () => {
  app = await startApp();
  base = app.base;
  alice = await createUser({ name: 'Alice', email: 'alice@example.com', password: 'alice-password' });
  bob = await createUser({ name: 'Bob', email: 'bob@example.com', password: 'bob-password' });
  aliceMcp = await mcpClient(base, alice.mcp_token);
  bobMcp = await mcpClient(base, bob.mcp_token);
  aliceInvoice = (
    await aliceMcp.call('create_invoice', { client: { name: 'Alice Client' }, items: [{ description: 'Secret work', unit_price: 999 }] })
  ).data;
  await aliceMcp.call('set_invoice_status', { invoice: aliceInvoice.number, status: 'sent' });
});

after(async () => {
  await aliceMcp?.client.close();
  await bobMcp?.client.close();
  await app?.close();
});

test("IDOR (MCP): Bob cannot read, edit or change the status of Alice's invoice", async () => {
  const n = aliceInvoice.number; // INV-0001, a number Bob does not have
  for (const [tool, args] of [
    ['get_invoice', { invoice: n }],
    ['update_invoice', { invoice: n, notes: 'pwned' }],
    ['set_invoice_status', { invoice: n, status: 'paid' }],
  ]) {
    const r = await bobMcp.call(tool, args);
    assert.equal(r.isError, true, tool);
    assert.match(r.text, /not found/, tool);
  }
  assert.equal((await bobMcp.call('list_invoices')).data.count, 0);
  assert.equal((await bobMcp.call('list_clients')).data.clients.length, 0);
  const mine = (await aliceMcp.call('get_invoice', { invoice: n })).data;
  assert.equal(mine.status, 'sent');
  assert.notEqual(mine.notes, 'pwned');
});

test("IDOR (web): Bob cannot open, edit, change status of or delete Alice's invoice", async () => {
  const cookie = await login(base, 'bob@example.com', 'bob-password');
  const n = aliceInvoice.number;
  assert.equal((await fetch(`${base}/app/invoices/${n}`, { headers: { cookie } })).status, 404);
  const edit = await postForm(base, `/app/invoices/${n}`, cookie, {
    client_name: 'X',
    'items[0][description]': 'x',
    'items[0][unit_price]': '1',
  });
  assert.equal(edit.status, 404);
  await postForm(base, `/app/invoices/${n}/status`, cookie, { status: 'paid' });
  await postForm(base, `/app/invoices/${n}/delete`, cookie, {});
  const dash = await (await fetch(`${base}/app`, { headers: { cookie } })).text();
  assert.doesNotMatch(dash, /Alice Client/);
  const after = (await aliceMcp.call('get_invoice', { invoice: n })).data;
  assert.equal(after.status, 'sent');
  assert.equal(after.client.name, 'Alice Client');
});

test('Clients with the same name are separate per user', async () => {
  await bobMcp.call('create_invoice', {
    client: { name: 'Alice Client', email: 'bob-side@example.com' },
    items: [{ description: 'Bob work', unit_price: 1 }],
  });
  const a = (await aliceMcp.call('get_invoice', { invoice: aliceInvoice.number })).data;
  assert.equal(a.client.email, '');
  assert.equal((await bobMcp.call('get_invoice', { invoice: '1' })).data.items[0].description, 'Bob work');
});

test('Auth: wrong password and unknown email fail the same way; /app requires login', async () => {
  for (const [email, password] of [
    ['alice@example.com', 'wrong-password'],
    ['nobody@example.com', 'whatever'],
  ]) {
    const res = await postForm(base, '/login', '', { email, password });
    assert.equal(res.status, 401);
    assert.match(await res.text(), /Incorrect email or password/);
  }
  const res = await fetch(`${base}/app/settings`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/login?next=%2Fapp%2Fsettings');
});

test('Auth: session cookie is httpOnly and SameSite=Lax; logout clears it', async () => {
  const res = await postForm(base, '/login', '', { email: 'alice@example.com', password: 'alice-password' });
  const setCookie = res.headers.getSetCookie().join('\n');
  assert.match(setCookie, /billable_session=/);
  assert.match(setCookie, /httponly/i);
  assert.match(setCookie, /samesite=lax/i);
  const cookie = await login(base, 'alice@example.com', 'alice-password');
  const out = await postForm(base, '/logout', cookie, {});
  assert.equal(out.status, 302);
  const cleared = out.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  assert.equal((await fetch(`${base}/app`, { redirect: 'manual', headers: { cookie: cleared } })).status, 302);
});

test('Auth: duplicate sign-up gets a friendly error', async () => {
  const res = await postForm(base, '/signup', '', { name: 'Alice again', email: 'ALICE@example.com', password: 'another-password' });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /already exists/);
});

test('Open redirect: "next" only accepts paths inside /app', async () => {
  const attempt = async (next) => {
    const res = await postForm(base, '/login', '', { email: 'alice@example.com', password: 'alice-password', next });
    return res.headers.get('location');
  };
  assert.equal(await attempt('/app/settings'), '/app/settings');
  assert.equal(await attempt('/app/invoices/INV-0001?x=1'), '/app/invoices/INV-0001?x=1');
  for (const evil of ['//evil.com', 'https://evil.com', '/app.evil.com', '/appx', '/app\\@evil.com', '/\\evil.com']) {
    assert.equal(await attempt(evil), '/app', evil);
  }
});

test('CSRF: cross-site posts are blocked; same-origin and proxied-host posts pass', async () => {
  const blocked = await postForm(base, '/login', '', { email: 'a', password: 'b' }, { origin: 'https://evil.example' });
  assert.equal(blocked.status, 403);
  const nullOrigin = await postForm(base, '/login', '', { email: 'a', password: 'b' }, { origin: 'null' });
  assert.equal(nullOrigin.status, 403);
  const viaReferer = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', referer: 'https://evil.example/page' },
    body: 'email=a&password=b',
  });
  assert.equal(viaReferer.status, 403);
  // Behind a proxy the Host header may differ from the public origin (APP_URL).
  const appOrigin = new URL((await import('../src/config.js')).config.appUrl).origin;
  const proxied = await postForm(base, '/login', '', { email: 'a', password: 'b' }, { origin: appOrigin });
  assert.equal(proxied.status, 401);
});

test('Public links: drafts are private, owner previews and bots are not counted as views', async () => {
  const draft = (await aliceMcp.call('create_invoice', { client: { name: 'Preview Co' }, items: [{ description: 'Work', unit_price: 5 }] }))
    .data;
  const url = local(base, draft.public_url);
  assert.equal((await fetch(url)).status, 404, 'draft hidden from the public');
  const cookie = await login(base, 'alice@example.com', 'alice-password');
  assert.equal((await fetch(url, { headers: { cookie } })).status, 200, 'owner can preview a draft');

  await aliceMcp.call('set_invoice_status', { invoice: draft.number, status: 'sent' });
  await fetch(url, { headers: { cookie } }); // owner preview
  await fetch(url, { headers: { 'user-agent': 'WhatsApp/2.23.20.0 A' } }); // link unfurl
  await fetch(url, { headers: { 'user-agent': 'Slackbot-LinkExpanding 1.0' } });
  await fetch(url, { method: 'HEAD' });
  assert.equal((await aliceMcp.call('get_invoice', { invoice: draft.number })).data.view_count, 0);

  const client = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (iPhone)' } });
  const html = await client.text();
  assert.equal((await aliceMcp.call('get_invoice', { invoice: draft.number })).data.view_count, 1);
  assert.doesNotMatch(html, /\$2[aby]\$/, 'no bcrypt hash in the page');
  assert.ok(!html.includes(alice.mcp_token), 'no connector token in the page');

  assert.equal((await fetch(`${base}/i/does-not-exist`)).status, 404);
});

test('Public ids are unguessable (96-bit, URL-safe)', () => {
  assert.match(aliceInvoice.public_url, /\/i\/[A-Za-z0-9_-]{16}$/);
});

test('Input limits: oversized and malformed form posts fail cleanly', async () => {
  const cookie = await login(base, 'alice@example.com', 'alice-password');
  const big = await postForm(base, '/app/invoices', cookie, { client_name: 'x'.repeat(300_000) });
  assert.equal(big.status, 413);
  assert.match(await big.text(), /<html/); // rendered error page, not a crash
  const long = await postForm(base, '/app/invoices', cookie, {
    client_name: 'x'.repeat(201),
    'items[0][description]': 'Work',
    'items[0][unit_price]': '1',
  });
  assert.equal(long.status, 400);
  assert.match(await long.text(), /client.name/);
  // qs turns a[b]=c into objects; zod must reject rather than crash.
  const shaped = await postForm(base, '/app/settings', cookie, { 'name[$ne]': 'x', default_due_days: '7' });
  assert.equal(shaped.status, 400);
});

test('Security headers: CSP without inline scripts, frame-ancestors none', async () => {
  const res = await fetch(`${base}/login`);
  const csp = res.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /fonts\.googleapis\.com/);
  assert.equal(res.headers.get('x-powered-by'), null);
  const html = await res.text();
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline <script> blocks');
});

test('MCP: a revoked token stops working immediately', async () => {
  const { rotateMcpToken } = await import('../src/services/users.js');
  const fresh = await rotateMcpToken(bob);
  const old = await bobMcp.client.callTool({ name: 'list_invoices', arguments: {} }).catch((e) => e);
  assert.ok(old instanceof Error && /401|Invalid or revoked/.test(old.message), String(old?.message));
  const renewed = await mcpClient(base, fresh.mcp_token);
  assert.equal((await renewed.call('list_invoices')).data.count, 1);
  await renewed.client.close();
});
