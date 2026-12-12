// Shared test harness: boots the real app on an in-memory Postgres (PGlite) and
// talks to it with the official MCP client, exactly as Claude would.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

process.env.DEMO_SEED = 'false';
const { initDb, db } = await import('../src/db/index.js');
const { createApp } = await import('../src/app.js');
const { createUser } = await import('../src/services/users.js');

export { db, createUser };

/** Start the app on a random port. Returns { base, close }. */
export async function startApp() {
  await initDb({ url: '', dir: 'memory://' });
  const server = createApp().listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await db.close();
    },
  };
}

/** Connect an MCP client for a user's connector URL. `call` parses JSON tool results. */
export async function mcpClient(base, token) {
  const client = new Client({ name: 'billable-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${token}`)));
  const call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    return { ...res, text: res.content?.[0]?.text, data: res.isError ? null : JSON.parse(res.content[0].text) };
  };
  return { client, call };
}

/** Log in through the real form and return the session cookie header. */
export async function login(base, email, password) {
  const res = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base },
    body: new URLSearchParams({ email, password }),
  });
  if (res.status !== 302) throw new Error(`login failed: ${res.status}`);
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

/** POST a form as a logged-in browser would (same-origin). */
export const postForm = (base, path, cookie, fields, headers = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', origin: base, ...headers },
    body: new URLSearchParams(fields),
  });

/** Raw JSON-RPC POST to the MCP endpoint. */
export const rawMcp = (base, path, body, headers = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

/** Swap the configured APP_URL host in a returned link for the test server's base URL. */
export const local = (base, url) => url.replace(/^https?:\/\/[^/]+/, base);
