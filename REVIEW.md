# Code review and hardening log

Scope: a full audit of Billable covering MCP correctness, money and business logic, security (OWASP-style), production readiness on Render, code quality, UI and docs. Every fix ships with a test.

|                     | Before                | After                                                 |
| ------------------- | --------------------- | ----------------------------------------------------- |
| Tests (`npm test`)  | 14 passing            | **52 passing** (4 files)                              |
| Lint (`npm run lint`) | none configured     | ESLint (flat config) + Prettier, clean                |
| `npm audit`         | 1 high                | 0 vulnerabilities                                     |
| CI                  | none                  | GitHub Actions: `npm ci`, lint, test on every push    |

**No critical issues were found**: no authentication bypass, no SQL injection, no cross-tenant data access and no XSS. Tenant isolation, escaping and parameterised queries were already sound. The new tests now pin that down. The issues below are what was found and fixed.

## Issues found and fixed

### High

| # | Where | What was wrong | Fix |
|---|---|---|---|
| H1 | `src/lib/util.js:39` | `isIsoDate('2026-02-31')` returned `true`, because `Date.parse` silently rolls it over to 3 March. The invalid string was **stored** as the invoice date. | Round-trip check: the parsed date must format back to the same string. Zod schema also adds a `pattern`, which Claude sees. Tests: `util.test.js`, `e2e.test.js` ("impossible dates"). |
| H2 | `src/mcp/server.js:270` | Malformed JSON posted to `/mcp` fell through to the app's HTML error page (400 `text/html`). MCP clients expect a JSON-RPC error. | MCP-scoped error handler: `-32700` parse error, `-32600` for an oversized body, JSON throughout. Test: "malformed JSON gets a JSON-RPC parse error". |
| H3 | `src/services/invoices.js:142,193` | Invoice numbers were `MAX(number)+1` inside a transaction. On real Postgres (READ COMMITTED) two concurrent creates for one user compute the same number. The second then hits `UNIQUE(user_id, number)` and returns a 500. | `SELECT … FROM users WHERE id = $1 FOR UPDATE` serialises creation per user. Edits, status changes and deletes now also lock the invoice row (`findOwned(…, { forUpdate: true })`). Test: "concurrent creates get unique, consecutive numbers" (see limitation L3). |
| H4 | `src/lib/money.js:65-71` | The tax rate was stored as `NUMERIC(6,3)` but totals were computed from the unrounded input. A rate of 18.1234 % gave one total on create and a **different total after any unrelated edit**, which recomputes from the stored 18.123. | `computeTotals` rounds the rate to 3 dp and returns it; that rounded value is what gets stored. Tests: unit test plus "a 3-decimal tax rate gives the same total after a reload". |
| H5 | `package.json` | `npm audit`: zod < 4.6.6 (GHSA-mrhx-c7xc-m3w5, memory exhaustion on oversized collections). | Upgraded to zod 4.6.7; the MCP SDK supports `^3.25 \|\| ^4`. All schemas checked under v4. |

### Medium

| # | Where | What was wrong | Fix |
|---|---|---|---|
| M1 | `src/lib/money.js:29,49` | Float artefacts in rounding: `1.005 × 100 = 100.4999…`, so ₹1.005 became ₹1.00 instead of ₹1.01. The same applied to `quantity × price`. | `shift()` trims to 15 significant digits before rounding. Line amounts use integer thousandths (`round(qty·1000) × unit / 1000`), and tax uses integer milli-percent. The browser preview mirrors this exactly. Tests: "rounding is half-up", plus a 2,000-case parity test that runs `public/js/app.js` against the server. |
| M2 | `src/services/invoices.js:85` | An oversized total threw a raw `RangeError`. Claude got "Billable hit an unexpected error" and the web editor showed a 500 page. | Money range errors become `UserError`s ("Invoice total is too large. The maximum invoice total is …"). Test: "an oversized total is a clear tool error". |
| M3 | `src/services/invoices.js:394`, `src/web/routes.js` | `present()` attached `_raw` (the full invoice row with internal ids), which the MCP layer then had to strip. The public route passed the **full owner row, including `password_hash` and `mcp_token`**, to the public template. Nothing was rendered, but it was one template typo away from a leak. | `present()` returns no internal ids. `getPublicInvoice` selects only the printable business fields. `stripRaw` was removed as dead code. Tests: "tool results never leak secrets or internal ids", and the public page contains no hash or token. |
| M4 | `src/mcp/server.js:260` (was `router.use(express.json())`) | The MCP JSON parser was mounted app-wide, so JSON bodies were parsed on `/login`, `/app/*` and every other route. | The parser and rate limiter are scoped to `POST /mcp` and `POST /mcp/:token`. |
| M5 | `src/db/index.js:57`, `src/server.js:14-28` | There was no `pool.on('error')` handler, so an idle connection dropped by Postgres would crash the process. There was no SIGTERM handling either: Render deploys cut in-flight requests and left the pool open. | Added a pool error listener, plus graceful shutdown (stop accepting connections, drain, close the pool, 10 s hard limit). Pool now has `idleTimeoutMillis` and `connectionTimeoutMillis`. |
| M6 | `src/db/index.js:26` | TLS was decided by a hostname regex (`render\.com\|neon\.tech\|…`). Also, an `sslmode` in the URL would override the `ssl` option inside `pg` and switch on full certificate verification. | `sslFor()` parses the URL. Render internal hosts (`dpg-xxx-a`, no dot) get no TLS; external hosts get TLS. `sslmode=disable/require` is honoured and then stripped, and `DATABASE_SSL=true/false` overrides. Tests: `util.test.js`. |
| M7 | `src/app.js:32,35` | Helmet sent `upgrade-insecure-requests` and HSTS on `http://localhost`. Safari upgrades localhost sub-resources to https, which breaks local dev. | Both are production only. |
| M8 | `src/lib/util.js:13-30`, `src/config.js:21` | "Today" and "overdue" used UTC. For an Indian freelancer, invoices created 00:00–05:30 IST were dated yesterday, and overdue flipped 5.5 h late. | `APP_TIMEZONE` (default `Asia/Kolkata`, validated at boot). `today()` uses it, and "paid this month" is computed in that zone. Test: "today is computed in the business time zone". |
| M9 | `src/services/invoices.js:123` | The web editor couldn't clear a client's email or address: `''` was treated as "not provided", so the old value silently came back. | Omitted fields keep their value; an explicit `''` clears it. Test: part of the web edit flow. |
| M10 | `src/web/routes.js:52,207` | Link-preview bots (WhatsApp, Slack, Telegram…) fetch the page when a freelancer pastes the link, so invoices were marked "Viewed" before the client opened them. `HEAD` requests also counted. | Known preview user agents and non-GET requests are not counted. `Cache-Control: private, no-store` and `noindex, nofollow` are set. Test: "owner previews and bots are not counted as views". |
| M11 | `views/editor.ejs:59,71,82` | `step="0.01"` on unit price and discount made the browser **block form submission** for values like `1.005`, which the server accepts and rounds. Found in the headless-browser run. | `step="any"` on money inputs; quantity is `min="0.001"`, matching the server's "greater than 0". |
| M12 | `public/css/app.css:281` | At 390 px every signed-in page scrolled horizontally by 31 px (nav plus Log out was too wide), and large stat figures overflowed their cards. | On small screens the nav wraps to its own row and stat figures scale down. Re-checked: no overflow on any page at 390 px. |
| M13 | `src/services/users.js:49` | Two sign-ups racing with the same email hit the unique index and returned a 500. | Catch `23505`, return "An account with that email already exists". Test: "duplicate sign-up gets a friendly error". |
| M14 | `src/web/routes.js:27-41` | The CSRF Origin check compared only against the `Host` header, which can differ from the public origin behind a proxy. | Also accepts the `APP_URL` host. `Origin: null` and malformed origins are blocked, and the block shows a rendered page. Test: "CSRF" (cross-site, `null`, Referer-only, proxied host). |

### Low

| # | Where | What was wrong | Fix |
|---|---|---|---|
| L1 | `src/mcp/server.js:73` | Tool schemas duplicated the service schemas with looser rules: no max lengths, no date pattern, no item limit. Claude couldn't see the real limits. | Tool shapes are built from the service schemas (`invoiceFields`, `profileInput`), with descriptions added. Test: schema assertions in "exposes the invoice tools". |
| L2 | `src/mcp/server.js:131` | `update_invoice` replaces all line items but was annotated `destructiveHint: false`. | `destructiveHint: true`. The `set_invoice_status` description now lists the allowed transitions. |
| L3 | `src/mcp/server.js:221,251` | A 401 without a `WWW-Authenticate` header (required by RFC 7235); no rate limit on `/mcp`. | `WWW-Authenticate: Bearer realm="billable", error="invalid_token"`, plus 120 req/min per IP with a JSON-RPC 429. |
| L4 | `src/services/invoices.js:82` | `%` and `_` in client filters acted as LIKE wildcards: a search for `%` matched every client. | Wildcards escaped. Test: "client search treats % and _ literally". |
| L5 | `src/services/invoices.js:266` | `tax_label: ''` from Claude stored a blank label on update; create defaulted to "Tax". | Same fallback on both paths. Test added. |
| L6 | `src/web/routes.js:49` | `next.startsWith('/app')` also accepted `/app.evil`, `/appx` and backslash tricks. These weren't exploitable (same-host paths), but the check was loose. | Strict pattern `^/app([/?#]\|$)`, no backslashes. Test: "Open redirect". |
| L7 | `src/services/users.js:12-36` | No max length on emails. Passwords over 72 bytes were silently truncated by bcrypt. The dynamic `SET` in `updateProfile` built column names from the zod output, which was safe but implicit. | Emails capped at 254 characters, passwords at 72 bytes, and the column list comes from a fixed allowlist (`PROFILE_COLUMNS`). |
| L8 | `src/server.js` (was `argv[1] === fileURLToPath(…)`) | The entry-point guard compared paths, which is fragile with symlinks and Windows drive-letter casing. | Split into `src/app.js` (factory, imported by tests) and `src/server.js` (entry point). `npm start` and render.yaml are unchanged. |
| L9 | `src/app.js:57-66` | An unknown invoice number rendered "Something went wrong" with a 404 status. Error views relied on `user` being in scope, which isn't true when the body parser fails (for example a 413), so the view itself could throw. | Titles follow the status, and `user` is always passed. Tests: "unknown invoice numbers render a 404 page", "oversized … form posts fail cleanly". |
| L10 | `src/services/invoices.js` → `src/lib/validation.js` | `describeZodError` lived in the invoices service but the users service also used it. | Moved to `lib/validation.js` (`parseInput`). |
| L11 | `public/js/app.js` | The editor read inputs by position (`inputs[1]`). Removing a row dropped keyboard focus to `<body>`. | Fields addressed by `data-field`; focus moves to the neighbouring row. The maths is a pure `previewTotals()` that a test runs against the server. |
| L12 | `src/db/seed.js:90` | Every seeded timestamp was "now": the paid demo invoice issued 40 days ago showed *Sent 12 Dec, Paid 12 Dec*. | Seeded invoices are created and sent on their issue date and paid 3 days ago, which makes for a believable demo. |
| L13 | `render.yaml` | The database was reachable from the internet. Node version came only from `engines`. | `ipAllowList: []` (private network only), `NODE_VERSION=22`, `APP_TIMEZONE`. Added `.nvmrc`. |
| L14 | Tooling | No linter, formatter, `.editorconfig` or CI. | ESLint 9 flat config, Prettier, `.editorconfig`, `.github/workflows/ci.yml`. `npm run lint` / `npm run format`. |
| L15 | `README.md` | Test count (14), architecture tree and env vars were out of date. | Updated. The demo prompt total (₹36,816.00) was recomputed and is correct, and a test pins it. |

### Checked and fine as-is

- **IDOR**: every service query is scoped by `user_id`; the new tests cover web and MCP read, edit, status and delete across two users.
- **XSS**: all user data goes through `<%= %>`, and `<%-` is only used for `include`. The CSP (`script-src 'self'`, no inline scripts) still loads Google Fonts and the app's own JS. Test: "Security headers".
- **SQL injection**: all queries are parameterised. The only dynamic SQL is the allowlisted profile columns and the fixed `WHERE` fragments in `listInvoices`.
- **Auth**: bcrypt cost 11 with a dummy hash for unknown emails (constant time); login and sign-up are rate-limited; cookies are `httpOnly`, `SameSite=Lax`, and `Secure` in production. Verified behind a simulated Render proxy: `trust proxy` plus `X-Forwarded-Proto` produces `Secure` cookies. Logout is a POST.
- **Public links**: 96-bit ids; drafts 404 for everyone but the owner.
- **Schema** is idempotent (`IF NOT EXISTS`), and the seed runs once (test: "Demo seed runs once").
- **Status machine**: transitions are enforced, paid and void are locked, and overdue is derived (`sent` and past due), never stored.
- **Currency change** re-prices stored lines at the new precision (INR 1000.50 → JPY 1001). Test added.

## Deliberately out of scope

| Item | Reason |
|---|---|
| Synchronizer CSRF tokens | `SameSite=Lax` plus a strict Origin/Referer check covers modern browsers; tokens would touch every form for little gain in an MVP. |
| Server-side session revocation | `cookie-session` is stateless, so logout clears only the current browser. Fine without password-change or "log out everywhere" features; switch to a session table when those land. |
| Per-user time zone | One `APP_TIMEZONE` fits the India-first launch. Per-user zones need a settings field and migration. |
| Account enumeration on sign-up ("already exists") | Standard UX trade-off; login itself does not reveal registered emails. |
| Renaming a client in the editor creates a new client | By design: clients are matched by name (as Claude uses them), so the old one stays with its history. A dedicated client editor is a product feature. |
| Migration tool and multi-instance boot lock | The schema is additive and idempotent, and the free tier runs one instance. Add a migration runner with `pg_advisory_lock` before scaling out. |
| In-memory rate-limit store | Correct for a single instance. Use a shared store (Redis or Postgres) when running more than one. |
| Password reset, email sending, account deletion | Product scope, not hardening. Billable deliberately sends no email. |
| The shared demo account is editable by anyone | Intentional, so reviewers can try it. Its connector URL can't be rotated. |
| Prettier on EJS, CSS and Markdown | No maintained EJS plugin; CSS and docs are hand-formatted and reviewed. |

## Limitations of this review (verify manually)

1. **Real Claude.ai connector**: not testable without a public URL. The protocol was verified with the official MCP SDK client and raw HTTP (initialize, tools/list, every tool, errors, 401/405/404). Connect the deployed URL in Claude once.
2. **MCP Inspector GUI** was not used; the SDK client exercises the same protocol.
3. **Concurrency test runs on PGlite**, which serialises transactions, so it guards the behaviour but can't reproduce the original race. The `FOR UPDATE` fix is standard Postgres. A CI job against a Postgres service container would prove it end to end.
4. **Graceful shutdown** is verified by code review only: Windows can't deliver SIGTERM to a Node process. It runs on Render (Linux).
5. **Visual check** was done in headless Chrome at 1366 px and 390 px (all pages, the editor interactions, an A4 PDF of the public invoice). Safari and Firefox were not tested.
