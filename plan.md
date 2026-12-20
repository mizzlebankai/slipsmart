# SlipSmart: Design and How It Works

## Purpose

SlipSmart is a web platform for browsing live football matches, buying tipster-created betting slips, and generating AI-assisted odds from a fixture screenshot or match. The home page introduces these three capabilities and directs visitors to the relevant pages.

This document describes the implementation currently in the repository. It is an architecture and behavior overview, not a guarantee that odds or predictions are accurate.

## Home page design

The home page is `public/index.html`. It is built from a few clear sections:

1. **Hero and primary actions** — Introduces the service and links to the slip marketplace and AI odds page.
2. **Live matches** — A horizontally scrolling strip for up to eight current matches, with a link to the full matches page.
3. **Latest slips** — A three-card preview of currently listed slips, with a link to browse the full marketplace.
4. **How it works** — Three cards explain purchasing a slip, uploading a screenshot, and receiving AI odds.

The HTML supplies the page structure and empty containers for dynamic content. The shared navigation and footer are inserted at runtime by `public/js/app.js`; the home page itself does not hard-code either one.

### Visual system

The page uses Bootstrap 5.3 for its responsive grid, spacing, cards, and buttons, plus Bootstrap Icons for visual cues. `public/css/style.css` defines SlipSmart-specific colors and components:

- Dark navy surfaces and subtle background gradients establish a sports/analytics look.
- Bright green is used for primary actions and positive emphasis; cyan is a secondary highlight.
- A light theme is also supported. The selected theme is stored in browser local storage.
- Cards, live indicators, odds chips, and match strips share styling across the site's pages.
- The Bootstrap grid stacks the feature cards on narrow screens, while the live match strip scrolls horizontally.

## Browser-side startup and page behavior

The home page loads Bootstrap's JavaScript bundle, then the shared frontend module (`public/js/app.js`) and the home-page module (`public/js/home.js`).

1. `SS.init()` requests `/api/config` to read feature/payment configuration.
2. If configured, it initializes Firebase Authentication and waits for the auth state.
3. It requests `/api/auth/me` to determine the current user and account details.
4. It renders the shared navigation and footer. The navigation adapts to the user (for example, sign-in/register links for guests, or account/admin links for signed-in users) and contains the theme toggle.
5. The home module fetches live matches from `/api/matches/live` and slip listings from `/api/slips`.
6. It renders up to eight matches and three slips into `#live-strip` and `#featured-slips`. A match links to its detail on the matches page; a slip links to its marketplace entry.
7. Empty results and failed requests are displayed in the relevant section rather than silently hidden.

Shared API calls include same-origin credentials, send Firebase ID tokens when Firebase authentication is active, parse JSON responses, and expose API errors. Dynamic text is escaped before it is inserted into HTML.

The home page loads its featured matches and slips once per page load; the live strip is not continuously refreshed by a timer.

## Main user journeys

### Browse live matches

- The browser requests `GET /api/matches/live`.
- The server delegates to the football data service. With an API-Sports key, it uses API-Sports and caches live results briefly; without a key, it returns configured demo fixtures.
- The home page displays the results. Selecting a match takes the user to `/matches.html` with that match's ID so the matches page can open its details.
- The full matches page also has routes for today's fixtures, match detail, and source status.

### Browse and buy a slip

- The browser requests `GET /api/slips`; the server returns active slips with public summary information and whether the signed-in user owns each one.
- Full slip content is returned only to a user who has completed a purchase for that slip (or to an admin).
- Purchasing requires login. The frontend asks the server to create a pending purchase reference, then opens Paystack checkout when configured.
- In local/non-production environments without Paystack configuration, the app can offer a simulated payment. Demo payments are disabled in production.
- On successful payment verification or a valid Paystack webhook, the server marks the purchase complete, grants any included AI credits, and attempts to send a receipt.
- Purchased slips are available from the account page.

### Generate AI odds

- The AI odds page supports uploading a match screenshot; the AI route also supports predictions for an individual fixture.
- AI generation requires an authenticated user and an available credit, except for admins. Screenshot uploads are limited to supported image formats and a maximum size of 1 MB.
- Groq is the primary AI provider for text and vision requests. Gemini is the fallback when Groq reports a quota/capacity error or an unsupported model/request; authentication errors are surfaced rather than hidden by fallback.
- On success, the server stores screenshot-generation history and deducts one credit from non-admin users. The interface can show the generated odds, picks, and confidence information described by the product.
- Screenshot files are temporary inputs, not retained user uploads. The server deletes them after successful or failed generation. Vercel deployments use temporary filesystem storage; no screenshot object-storage bucket is planned.
- AI requests are rate-limited per user and tenant. The feature needs an AI provider key; AI credits can be purchased through the payment flow.

## Application structure

| Area | Responsibility |
|---|---|
| `public/*.html` | Static page structures for the home, matches, slips, account, auth, admin, and AI odds pages |
| `public/js/app.js` | Shared API client, user/config state, authentication setup, navigation/footer, theme, and payment checkout |
| `public/js/home.js` | Fetches and renders home-page live matches and featured slips |
| `public/css/style.css` | Shared responsive styles and theme variables |
| `server.js` | Express app setup, API route mounting, webhook handling, static file serving, and health/config endpoints |
| `src/routes/` | HTTP handlers for auth, matches, slips, payments, and AI features |
| `src/services/` | Integrations with football data, Groq/Gemini, Firebase, Paystack, and email |
| `src/middleware/` | Tenant resolution and API/provider rate limits |
| `src/db.js` | Current SQLite schema, migrations, and default application settings |

SQLite stores users, sessions, slips, purchases, settings, and AI generation records in local development and tests when `DATABASE_URL` is unset. With `DATABASE_URL` configured (and outside tests or an explicit SQLite override), the async application database layer uses Postgres. The Vercel-compatible Express app initializes the selected database before handling requests. Express serves the static frontend from `public/` and exposes the backend under `/api`.

## Deployment and database migration plan

### Target architecture

The planned deployment is:

- **Vercel** serves the static frontend from `public/` and runs the Express API as serverless functions under `/api/*`.
- **Supabase Postgres** stores durable application data currently held in local SQLite.
- **Firebase Auth remains in place** for authentication and Firebase user profiles. Supabase is not a Firebase Auth migration.
- Tenants without custom domains use path-based URLs such as `https://<project>.vercel.app/t/<tenant-slug>`.
- Screenshot uploads stay temporary and are deleted after generation. **Supabase Storage is not required** for this flow.

The runtime and database portions of this architecture are implemented and have passed focused live Supabase checks. Vercel preview deployment, importing existing production data, and production cutover have not been completed. Do not route production traffic to Vercel until the remaining readiness gates below pass.

### Current migration status — 2026-10-16

- Supabase migrations `001_initial_postgres.sql` and `002_ledger_currency_code.sql` are applied and recorded in `schema_migrations`. The second migration added `ledger_entries.currency_code` and backfilled it from existing `metadata_json.currency` values where present.
- The app uses the Supabase transaction-pooler `DATABASE_URL` at runtime. Migration tooling uses `DIRECT_URL`; the direct hostname was IPv6-only from the current development environment, so migrations were applied manually in the Supabase SQL Editor.
- SQLite remains available for tests and local development. The Postgres adapter, async route/database calls, atomic transactions, versioned schema/import tooling, Vercel Express export, and Redis-backed shared rate limiting are implemented.
- Live Postgres checks passed for local password signup/login and `/api/auth/me`, superadmin tenant creation/listing, slip create/list, mocked AI generation persistence, simulated payment fulfillment with a `GHS` ledger currency code, and the sixth AI request returning HTTP 429. Temporary check records were removed afterward.
- These were focused integration checks, not a complete production-flow acceptance test. Firebase authentication was disabled only for the local password-auth check; AI used a mock; payment fulfillment was simulated without contacting Paystack. Firebase token flows, real AI provider calls, and Paystack test-mode verification remain to be exercised.
- `npm test`: 23 passed, 0 failed after the Redis initialization-order fix and ledger-currency changes.
- The Redis credential was shared during setup; rotate it before production use and update local/deployment environment variables.
- Existing SQLite production data has not been imported or reconciled. No Vercel preview or production cutover has occurred.

### Work plan

1. **Baseline and protect current data**
   - **Status: Partially complete.** A baseline suite was recorded and `.env` is ignored by Git. Back up the production SQLite database, including WAL data, before importing or cutting over.
   - Record the current SQLite schema, migrations, environment requirements, and working test baseline.
   - Back up the SQLite database, including WAL data, before schema or data-migration work.
   - Keep credentials and local data out of Git and deployment bundles; use platform environment variables for secrets.

2. **Move the application database from SQLite to Postgres**
   - **Status: Implemented and live-checked against Supabase.** The complete automated suite passes on SQLite; continue exercising the remaining production-auth/provider/payment flows before cutover.
   - Inventory all SQL calls in routes, middleware, services, startup/bootstrap code, tests, and provider-usage logic.
   - Replace the synchronous `node:sqlite` access pattern with an async Postgres data layer. This requires updating callers and transaction boundaries; it is not a connection-string-only change.
   - Create versioned Postgres migrations for tenants, users, sessions, slips, purchases, settings, AI generations, ledger entries, audit logs, invites, and provider usage/configuration. Preserve constraints, indexes, tenant scoping, and atomic credit/payment operations.
   - Adapt SQLite-specific behavior such as `?` placeholders, `lastInsertRowid`, `BEGIN IMMEDIATE`, `PRAGMA` schema checks, and conflict/update expressions to Postgres semantics.
   - Use Supabase's serverless-appropriate pooled connection method for Vercel; keep database credentials server-side only.

3. **Migrate and verify existing records**
   - **Status: Tooling implemented; production data import not run.** Use a backed-up SQLite source and an empty, non-production Supabase target for the first import and reconciliation.
   - Build a repeatable SQLite-to-Postgres import that preserves primary keys, Firebase UIDs, tenant relationships, balances, purchase/payment references, audit history, and session expiry data.
   - Import into a non-production Supabase project first. Compare table counts, balances, tenant ownership, key relationships, and representative API behavior.
   - Plan a short write freeze for final export/import and verify the Postgres identity sequences before cutover. Keep the untouched SQLite backup for rollback.

4. **Make API runtime safe for Vercel**
   - **Status: Implemented; preview deployment still required.** Redis connection and limiter initialization order was verified against the configured Redis service.
   - Add a Vercel-compatible Express entrypoint that exports the app without starting a long-lived listener on import. Move startup-only work (rate-limit store connection and superadmin bootstrap) into a serverless-safe, idempotent initialization path.
   - Confirm every route uses persistent Postgres rather than instance-local state. Configure a shared rate-limit store for serverless instances instead of relying on per-process memory.
   - Keep screenshot processing on temporary filesystem storage, delete files in all success/error paths, and verify Vercel request-size and execution-time limits against the 1 MB upload limit and AI provider latency.

5. **Configure Vercel frontend and API**
   - **Status: Configuration added; not deployed or preview-tested.**
   - Configure Vercel to serve the static frontend from `public/` and route `/api/*` requests to the Express app without changing same-origin browser API calls.
   - Verify authentication, cookies, Firebase token calls, redirects, Paystack return/webhook URLs, path-based tenant URLs, and custom-domain/tenant resolution on the Vercel domain.

6. **Configure production environment and security**
   - **Status: Local placeholders and deployment guidance exist; production settings are not verified.** Rotate the Redis credential shared during setup before placing it in production.
   - Set production secrets in Vercel environment variables; keep Supabase credentials and provider/payment/email secrets server-side.
   - Preserve Firebase Auth and configure Firebase Admin credentials securely for Vercel.
   - Set production `NODE_ENV`, strong session/impersonation secrets, provider/payment/email keys, Supabase connection details, and shared rate-limit storage as applicable.
   - Ensure `.env`, service-account JSON, local SQLite files, uploads, and scratch artifacts are excluded from Git and deployment bundles. Rotate any credential that has been exposed in a tracked file or deployment artifact.

7. **Test, stage, and cut over**
   - **Status: Focused local/live Supabase checks complete; full staging and cutover remain.**
   - Run the full unit/integration suite against both SQLite test fixtures and a disposable Postgres database.
   - Test signup/login, Firebase auth, tenant isolation, invites, credit allocation/use, slips and purchases, Paystack webhooks, AI fallback, screenshot cleanup, rate limiting, and admin flows on Vercel.
   - Deploy preview environments first, inspect logs and health checks, then schedule the final data import and production cutover.
   - Retain the SQLite backup and a documented rollback path until production data and critical flows have been verified.

### Deployment readiness gates

- The Postgres migration and data reconciliation pass without losing user, tenant, credit, purchase, or audit data.
- No production request relies on Vercel instance-local SQLite, sessions, uploads, or in-memory rate-limit state.
- Screenshot uploads are limited to 1 MB, stay within Vercel's request-size limit, and are removed after processing; no object-storage bucket is needed unless upload requirements change.
- All critical user and admin flows pass on a Vercel preview before DNS or production traffic is switched.

## Configuration and operating notes

The available features depend on server environment configuration:

- `APISPORTS_KEY` enables live football data; demo fixtures are used if it is absent.
- `GROQ_API_KEY` enables the primary AI provider; `GEMINI_API_KEY` enables the fallback provider.
- Paystack keys enable real checkout. Without them, demo payments are available only outside production.
- Firebase configuration enables Firebase authentication; the shared client checks configuration before initializing it.
- Receipt email requires the configured email service and sender details.

The page's age/responsible-play copy is informational. Betting slips and generated odds are analysis, not guarantees, and the footer explicitly warns users to bet responsibly.
