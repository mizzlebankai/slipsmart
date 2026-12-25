# SlipSmart

SlipSmart is a tenant-aware slips marketplace with user accounts, AI predictions, and role-based tenant management.

## Coursework sportsbook scope

The current demonstration scope is a SportyBet-style simulated betting platform. Matches,
fixtures, odds, and results are administrator-controlled simulation data. Registration,
deposits, and withdrawals use Paystack test-mode payment rails. The interface uses SlipSmart
branding and is not affiliated with SportyBet.

Run the demo with SQLite (`SLIPSMART_DB_PATH` or the default `data/slipsmart.db`). Configure
`PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY`, and the minor-unit settings from `.env.example`.
The registration flow activates an account only after a successful Paystack verify or a
signature-checked webhook. All balance changes are recorded in `ledger_entries`; settlement
and payment fulfilment are idempotent.

## Configuration

Copy `.env.example` to `.env` and configure the credentials needed for the services you use. Set `APP_DOMAIN` to the base domain serving tenant subdomains (for example, `slipsmart.example.com`). Set `SUPERADMIN_EMAIL` to the platform administrator's email before starting the server.

When Firebase authentication is enabled, the bootstrap routine links an existing Firebase account with that email or creates one and sends its password-reset link using the configured Resend sender. Configure `RESEND_API_KEY` and `RECEIPT_FROM` before first boot if the Firebase user does not already exist.

Without Firebase, first boot creates a one-time invite token for the superadmin and prints the token and invite endpoint in the server log. Set the password through `POST /api/auth/accept-invite?tenant=default` with JSON containing the `token` and a password of at least eight characters. The token expires after 24 hours. Keep the startup log private and discard the token after use.

The server uses Supabase Postgres when `DATABASE_URL` is set, except when `NODE_ENV=test` or `SLIPSMART_DB_PATH` explicitly selects SQLite. Local development and tests otherwise use SQLite. `SLIPSMART_DB_PATH` and `SLIPSMART_UPLOADS_DIR` optionally set isolated SQLite and upload locations; the defaults are `data/slipsmart.db` and `uploads/`. Screenshot uploads are deleted after AI generation succeeds or fails. On Vercel, uploads use the function's temporary directory; they are not retained as user files.

## Supabase migration tooling

The application database layer supports Postgres at runtime. Configure `DATABASE_URL` with the Supabase Postgres **transaction pooler** connection string for application traffic and `DIRECT_URL` with the direct Supabase Postgres connection string for schema migrations and the SQLite importer. The application uses only `DATABASE_URL`; `migrate:postgres` requires `DIRECT_URL`, and the SQLite importer prefers `DIRECT_URL` but falls back to `DATABASE_URL`. Keep both server-side and private. Apply migrations before starting the application:

```sh
npm run migrate:postgres
```

For an existing installation, stop writes to the app, back up the SQLite database, and import into the newly migrated, still-empty Supabase database **before starting the application against it**:

```sh
npm run import:sqlite-to-postgres -- --apply
```

The importer refuses non-empty target tables, imports the existing table IDs and relationships transactionally, verifies row counts, and updates Postgres identity sequences. It derives ledger `currency_code` from existing currency metadata where available. Starting the app against a new, empty schema initializes the default tenant and settings; after that, the importer intentionally refuses to merge data. The app continues to use SQLite when `DATABASE_URL` is unset. Tests and isolated local runs can force SQLite by setting `NODE_ENV=test` or `SLIPSMART_DB_PATH`.

The runtime conversion does not itself perform a live import or production cutover. Finish the Vercel/serverless setup and validate critical flows against a disposable Supabase project before routing production traffic.

## Vercel deployment

Vercel runs the Express app exported by `server.js` as a serverless function; it does not start the long-lived local HTTP listener. Runtime initialization is cached once per warm instance and initializes the database, shared rate-limit store, and optional superadmin bootstrap before serving requests. Express serves static files from `public/` alongside the API.

Configure `DATABASE_URL` with the Supabase transaction-pooler URL, `DIRECT_URL` with the direct Postgres URL for migration tooling, `REDIS_URL` with a reachable Redis service, and the other production secrets listed in `.env.example` in Vercel's server-side environment variables. `REDIS_URL` is required on Vercel: without it, the serverless handler fails initialization rather than silently using per-instance rate limits. Verify function duration and memory settings against the selected Vercel plan and exercise login, tenant paths, uploads, payment webhooks, and rate limits in a preview deployment before production cutover.

## Tenants and subdomains

Tenant resolution uses this order:

1. A valid impersonation token, when supplied.
2. A tenant path such as `/t/acme/slips.html` or `/t/acme/`, resolving slug `acme`.
3. A hostname matching a tenant's configured `custom_domain`.
4. A tenant slug in front of `APP_DOMAIN`, such as `acme.slipsmart.example.com` resolving slug `acme`.
5. The `X-Tenant-ID` header or `?tenant=<slug>` query parameter.
6. The `default` tenant when no selector is supplied.

Path-based tenant URLs work without owning a domain. Internal page links preserve the `/t/<slug>` prefix, and frontend API requests carry the selected tenant so the API uses the same tenant context.

For subdomains, point wildcard DNS such as `*.slipsmart.example.com` at the SlipSmart server or load balancer, configure TLS and host forwarding there, and set `APP_DOMAIN=slipsmart.example.com`. Create a tenant whose slug matches the desired subdomain. Custom domains must resolve to the same server and be set on the tenant record through the superadmin interface/API.

All tenant-owned reads and writes are scoped to the resolved tenant. A user or admin from another tenant cannot use a different slug to access that tenant's data.

## Adding a subadmin

Create a tenant from the Superadmin dashboard, providing its name, slug, owner email, and owner name. The owner is created with the `subadmin` role and becomes that tenant's owner. The API equivalent is:

```http
POST /api/superadmin/tenants
Content-Type: application/json

{"name":"Acme","slug":"acme","owner_email":"admin@acme.example","owner_name":"Acme Admin"}
```

The response contains either a Firebase password-reset link or, without Firebase, a one-time invite token accepted through `/api/auth/accept-invite?tenant=acme`. Invite tokens expire after 24 hours. Tenant administrators can manage only their own tenant using `/api/subadmin/*`.

## Allocating AI credits

The platform credit pool is initialized from `PLATFORM_AI_CREDIT_POOL` when the database is first set up. Superadmins allocate credits from that pool to a tenant with the tenant's **Allocate Credits** action or `POST /api/superadmin/tenants/:id/credits`. This decreases the platform pool and increases the tenant's available pool.

A subadmin can transfer credits from the tenant pool to one of its users with `POST /api/subadmin/credits/allocate`, providing `{ "userId": 123, "credits": 10 }`. AI use deducts one credit from the user's wallet. Admin and superadmin accounts are exempt from AI credit charges. Credit transfers and usage are recorded in the ledger.

Changing `PLATFORM_AI_CREDIT_POOL` after database initialization does not overwrite the existing stored pool balance.

## Ledger

`ledger_entries` is the append-only transaction history for a tenant and user. Each entry has a unique reference, a type, an amount, a resulting balance, an optional `currency_code`, metadata, and a timestamp. Monetary entries store their ISO currency code (for example `GHS`) in `currency_code`; AI-credit and allocation entries leave it null because their amounts are credit units, not money.

- `sale`: a completed purchase, recorded in the currency's minor units (for GHS, pesewas).
- `platform_fee`: Paystack's reported fee, recorded as a negative minor-unit amount.
- `ai_credit_purchase`: AI credits added to a user's balance; amount and balance are credit units, not money.
- `ai_credit_usage`: one credit consumed by AI, recorded as `amount = -1`; its reference is the AI generation ID.
- `credit_allocation`: credits transferred from the platform to a tenant or from a tenant to a user.
- `payout`: reserved for payout records.

Payment completion and its ledger entries are performed atomically. Ledger references are unique so a purchase or AI generation cannot create duplicate entries on retries.

## Impersonation and audit

Superadmins can request a short-lived (15-minute) signed impersonation token for a tenant with `POST /api/superadmin/tenants/:id/impersonate`. The client sends that token in `X-Impersonate-Tenant` on subsequent tenant requests; the server resolves the tenant and acts as its subadmin while retaining the superadmin actor identity for authorization.

Each impersonation request is written to `audit_logs` as `tenant.impersonate`, including the actor, tenant, target subadmin, timestamp, and expiry metadata. The superadmin audit-log endpoint and dashboard expose these records. Other privileged tenant operations, including tenant creation, configuration changes, and credit allocations, are also audited.
