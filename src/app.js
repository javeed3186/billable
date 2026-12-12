import express from 'express';
import helmet from 'helmet';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { db } from './db/index.js';
import { mcpRouter } from './mcp/server.js';
import { webRouter } from './web/routes.js';

/** Build the Express app (no listening, no DB connect), so tests can mount it on any port. */
export function createApp() {
  const app = express();
  app.set('trust proxy', 1); // Render terminates TLS one hop in front of us.
  app.set('view engine', 'ejs');
  app.set('views', fileURLToPath(new URL('../views', import.meta.url)));
  app.disable('x-powered-by');

  app.use(
    helmet({
      // same-origin: browsers send a real Origin on our own form posts (needed for the
      // CSRF check) while invoice URLs never leak to other sites via Referer.
      referrerPolicy: { policy: 'same-origin' },
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          imgSrc: ["'self'", 'data:'],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          // Upgrading on http://localhost breaks local dev in Safari; production is HTTPS-only anyway.
          upgradeInsecureRequests: config.isProd ? [] : null,
        },
      },
      strictTransportSecurity: config.isProd,
    }),
  );

  app.get('/healthz', async (_req, res) => {
    try {
      await db.one('SELECT 1 AS ok');
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  // No OAuth: the connector URL carries its own token. Answer discovery probes with clean JSON 404s.
  app.use('/.well-known', (_req, res) => res.status(404).json({ error: 'not_found' }));

  // MCP endpoint first: it has its own JSON body parsing, rate limit and token auth.
  app.use(mcpRouter());

  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url)), { maxAge: config.isProd ? '1h' : 0 }));
  app.use(webRouter());

  app.use((req, res) =>
    res.status(404).render('error', { title: 'Not found', message: "We couldn't find that page.", user: req.user ?? null }),
  );
  app.use((err, req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error(err);
    // Only errors explicitly marked safe (UserError, body-parser 4xx) show their message; never a stack trace.
    const message = err.expose ? err.message : 'Please try again in a moment.';
    res.status(status).render('error', { title: status === 404 ? 'Not found' : 'Something went wrong', message, user: req.user ?? null });
  });
  return app;
}
