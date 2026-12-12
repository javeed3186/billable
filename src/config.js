import { readFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

// Minimal .env loader (avoids a dependency; production uses real env vars).
if (existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

const env = process.env;
const isProd = env.NODE_ENV === 'production';
const port = Number(env.PORT || 3000);

if (isProd && !env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET must be set in production');
}

// Business time zone for "today", due dates and overdue checks. Fail fast on a typo.
const timezone = env.APP_TIMEZONE || 'Asia/Kolkata';
try {
  new Intl.DateTimeFormat('en-US', { timeZone: timezone });
} catch {
  throw new Error(`APP_TIMEZONE "${timezone}" is not a valid IANA time zone (e.g. Asia/Kolkata, UTC)`);
}

// Render exposes the public URL as RENDER_EXTERNAL_URL.
const appUrl = (env.APP_URL || env.RENDER_EXTERNAL_URL || `http://localhost:${port}`).replace(/\/+$/, '');

export const config = Object.freeze({
  isProd,
  port,
  appUrl,
  timezone,
  sessionSecret: env.SESSION_SECRET || randomBytes(32).toString('hex'),
  databaseUrl: env.DATABASE_URL || '',
  // "true" / "false" forces TLS on or off; empty means auto-detect (see db/index.js).
  databaseSsl: env.DATABASE_SSL || '',
  dataDir: env.DATA_DIR || '.data/pglite',
  demoSeed: (env.DEMO_SEED ?? 'true') === 'true',
  demoMcpToken: env.DEMO_MCP_TOKEN || '',
});
