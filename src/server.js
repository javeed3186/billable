// Entry point: connect the database, seed the demo account once, listen, and shut down cleanly.
import { config } from './config.js';
import { initDb, db } from './db/index.js';
import { seedDemo } from './db/seed.js';
import { createApp } from './app.js';

const dbName = await initDb();
if (config.demoSeed && (await seedDemo())) console.log('Seeded demo account demo@billable.app');

const server = createApp().listen(config.port, () => {
  console.log(`Billable listening on ${config.appUrl} (db: ${dbName}, tz: ${config.timezone})`);
});

// Render sends SIGTERM on deploys and restarts: finish in-flight requests, then close the pool.
let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received, shutting down`);
  setTimeout(() => process.exit(1), 10_000).unref();
  server.close(async () => {
    await db.close().catch((err) => console.error('[db] close failed', err));
    process.exit(0);
  });
  server.closeIdleConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
