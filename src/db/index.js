import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

/**
 * Thin database adapter with one API over two drivers:
 *   - Production: real Postgres via `pg` (DATABASE_URL).
 *   - Local dev / tests: PGlite, an embedded WASM Postgres (no install needed).
 * Both speak the same SQL, so there is a single code path for queries.
 *
 * API: db.query(sql, params) -> rows[]
 *      db.one(sql, params)   -> first row | null
 *      db.tx(async (q) => ...) runs inside a transaction; q has query/one.
 */
let driver = null;

const wrap = (run) => ({
  query: async (sql, params = []) => (await run(sql, params)).rows,
  one: async (sql, params = []) => (await run(sql, params)).rows[0] ?? null,
});

/**
 * Decide whether to use TLS. Render's internal URL has a bare host (dpg-xxxx-a) and no TLS;
 * its external URL (dpg-xxxx-a.singapore-postgres.render.com) and other managed hosts need TLS.
 */
export function sslFor(url, override = config.databaseSsl) {
  if (override === 'true') return { rejectUnauthorized: false };
  if (override === 'false') return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const mode = parsed.searchParams.get('sslmode');
  if (mode === 'disable') return false;
  if (mode) return { rejectUnauthorized: false };
  const host = parsed.hostname;
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  return !local && host.includes('.') ? { rejectUnauthorized: false } : false;
}

async function connectPg(url) {
  const { default: pg } = await import('pg');
  // sslmode in the URL would override the ssl option below, so it is stripped once read.
  const cleanUrl = new URL(url);
  const ssl = sslFor(url);
  cleanUrl.searchParams.delete('sslmode');
  const pool = new pg.Pool({
    connectionString: cleanUrl.toString(),
    ssl,
    max: 10, // Render's free Postgres allows ~100 connections; one small web instance needs few.
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  // Without this listener, an idle client dropped by the server crashes the process.
  pool.on('error', (err) => console.error('[db] idle client error', err.message));
  return {
    name: 'postgres',
    run: (sql, params) => pool.query(sql, params),
    exec: (sql) => pool.query(sql),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrap((s, p) => client.query(s, p)));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function connectPglite(dir) {
  const { PGlite } = await import('@electric-sql/pglite');
  if (dir !== 'memory://') await mkdir(dir, { recursive: true });
  const pg = new PGlite(dir);
  await pg.waitReady;
  return {
    name: dir === 'memory://' ? 'pglite (memory)' : `pglite (${dir})`,
    run: (sql, params) => pg.query(sql, params),
    exec: (sql) => pg.exec(sql),
    tx: (fn) => pg.transaction((t) => fn(wrap((s, p) => t.query(s, p)))),
    close: () => pg.close(),
  };
}

/** Connect and apply the (idempotent) schema. Safe to run on every boot. */
export async function initDb({ url = config.databaseUrl, dir = config.dataDir } = {}) {
  driver = url ? await connectPg(url) : await connectPglite(dir);
  const schema = await readFile(fileURLToPath(new URL('./schema.sql', import.meta.url)), 'utf8');
  await driver.exec(schema);
  return driver.name;
}

function ensure() {
  if (!driver) throw new Error('Database not initialised: call initDb() first');
  return driver;
}

export const db = {
  query: async (sql, params = []) => (await ensure().run(sql, params)).rows,
  one: async (sql, params = []) => (await ensure().run(sql, params)).rows[0] ?? null,
  tx: (fn) => ensure().tx(fn),
  close: async () => {
    const d = driver;
    driver = null;
    if (d) await d.close();
  },
};
