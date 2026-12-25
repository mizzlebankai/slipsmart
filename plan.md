# SlipSmart: Current State and Production Plan

## Purpose

SlipSmart is a football betting and wallet platform with:

- Firebase account creation and verified-email login
- Real Paystack deposits and withdrawals
- Manual KYC review by administrators
- Admin-controlled football matches and bet settlement
- Live football fixture feeds
- Wallet balances and append-only ledger records
- AI-assisted odds and booking-code tools

This document records what is implemented, what is verified, and what remains before
production launch.

## Current working functions

The following functions are implemented in the repository and have been exercised by
the current test suite or live server checks.

### Authentication and accounts

- Firebase account creation with email/password
- Firebase email verification
- Firebase login and ID-token session synchronization
- Database account provisioning on first verified login
- Tenant-scoped user lookup
- Local password login fallback for development/test
- Logout and session expiry
- Superadmin bootstrap and invite handling
- Admin email allow-list and role assignment
- Banned-user enforcement

Status: implemented. Firebase account creation/login, database provisioning, and server
health have been checked. Full browser acceptance remains.

### Wallet and payments

- Create a pending Paystack registration or deposit payment event
- Initialize real Paystack transactions
- Verify Paystack transactions
- Idempotent payment fulfilment
- Credit a deposit to the user balance
- Write append-only wallet ledger entries
- Show wallet balance and recent ledger history
- Registration activation and starting wallet bonus
- Paystack withdrawal transfer support
- Withdrawal hold and rejection refund

Status: live Paystack initialization is verified with the configured live keys.
Browser checkout, callback verification, webhook verification, and real-money acceptance
testing still require controlled production/staging checks.

### Manual KYC

- Upload PDF, JPEG, or PNG documents up to 5 MB
- Required full name, date of birth, document type, and consent
- Reject users under 18
- Store a random server-side filename
- Keep documents outside the public directory
- Create a pending KYC submission
- Admin can view the private document through an authenticated endpoint
- Admin can verify or reject with a reason
- Rejected users can submit again
- Withdrawals require verified KYC
- Audit log records review decisions
- KYC records contain consent and retention timestamps
- Startup deletes expired KYC documents and marks them deleted

Status: implemented and covered by the sportsbook test. PostgreSQL columns are applied.
Production object storage, malware scanning, and retention-policy review remain.

### Match and betting functions

- Create admin-controlled matches
- Select live leagues, teams, and emblems from API-Football, with Football-Data.org
  fallback
- Search competitions by typed league name and choose among country-specific matches
- Persist provider-backed leagues, teams, and squads in tenant-scoped tables and use
  database IDs for match references
- Load squads only when needed for match events
- Store selected league and team emblems with each match
- Choose the simulation winner (`home`, `draw`, or `away`) at match creation
- Set match status (`scheduled`, `live`, `finished`)
- Start an automatic live match simulation
- Advance the match minute and countdown
- Generate a seeded, minute-based event schedule with a scoreline matching the
  configured simulation target
- Generate goals with current squad players when provider rosters are available
- Generate corners, shots, saves, fouls, cards, substitutions, offsides, and injuries
- Track match events and possession
- Render event markers on a simulated football field
- Auto-finish the simulation from the configured duration
- Derive the final result from goals generated during the live simulation
- Disable manual result setting (`POST /api/admin/matches/:id/result` returns `405`)
- Atomically settle pending bets
- Freeze leg odds at bet placement
- Place single or accumulator bets
- Reject insufficient balance or finished matches
- Debit stake and write a ledger entry
- Credit winning payouts with a unique reference
- Create and load booking codes
- Expire booking codes
- Show current betting markets

Status: implemented and covered by tests. The admin dashboard syncs current league and
team data from API-Football and falls back to Football-Data.org; cached records remain
available when providers are unavailable. Squad data is fetched on demand and used to
assign generated scorers. Team/league foreign keys use local database IDs. The public
home and matches pages display only admin-created matches. The simulation stores goals,
corners, minute, activity, scorers, possession, event timeline, countdown, and
settlement state.

### Live football data

- Fetch live and today's fixtures from API-Sports
- Fetch live/today fixtures through the provider fallback service
- Retrieve current competition, team, and squad records from the configured providers
- Cache provider responses
- Return source and availability metadata
- Display live API fixtures only in the admin dashboard

Status: live API-Sports response verified. The live feed is separate from
admin-controlled betting markets and is not mixed into the public home or matches
pages.

### Admin functions

- Create matches
- Choose the simulation winner
- Start automatic live match simulations
- Review generated results and match events; manual result entry is disabled
- Review KYC queue
- View private KYC documents
- Approve or reject KYC
- Review withdrawals
- Approve or reject withdrawals
- View payment events
- View audit logs

Status: implemented. The admin dashboard shows live API fixtures separately from
admin-created matches, syncs current team catalogs, and lets the administrator choose
the simulation target.

### AI and marketplace functions

- AI odds generation
- AI provider fallback
- AI credit metering
- Screenshot upload and temporary cleanup
- Slip marketplace create/list/purchase
- Purchased-slip access
- Receipt email support

Status: implemented, but these functions are separate from the core betting flow and
require provider keys.

### Superadmin and tenant functions

- Create, list, and disable tenants
- Assign tenant ownership
- Impersonate tenants
- Allocate tenant AI credits
- View provider usage and audit logs

Status: implemented. Multi-tenancy remains available in the repository but is not the
primary user flow.

## Verified baseline

- Previous full test suite: 28 tests passed, 0 failed; this predates the latest provider fixes.
- Latest targeted football-provider and sportsbook tests: 10 passed, 0 failed.
- Server health: `/health` returns `{"ok":true}`.
- `/api/config` reports Firebase and live Paystack enabled.
- Live API-Sports fixture request returns real fixture data.
- PostgreSQL payment, match, betting, withdrawal, and KYC tables exist.
- PostgreSQL migrations `001`–`010` are applied to the configured database.
- PostgreSQL startup now checks for migration `010_league_season.sql`; SQLite applies
  the season column at startup.
- Production match simulation columns are verified in the `matches` table.
- Production league, team, player, and match-event schema is available.
- Server health responds after restart with the scoped development watcher.

## Account creation design

The current production account flow is:

1. The user creates a Firebase email/password account.
2. Firebase sends an email verification link.
3. The user verifies the email.
4. The user logs in.
5. The browser sends the Firebase ID token to `/api/auth/sync`.
6. The server verifies the token and creates the database account if absent.
7. The server writes the Firebase UID, email, display name, tenant ID, role, and default
   account values.
8. The user receives a database session or continues using Firebase token auth.

The database account is created only after Firebase verifies the email. This prevents
unverified Firebase accounts from becoming application users.

### Account creation safeguards

- Keep email verification mandatory.
- Generate a random or server-managed password for local database records.
- Do not trust display name or role claims from the browser.
- Use the server's `ADMIN_EMAILS` allow-list for administrator assignment.
- Use a database uniqueness constraint on Firebase UID and email.
- Handle concurrent first-login provisioning without duplicate users.
- Record account creation in the audit log.
- Add a server endpoint for account provisioning instead of allowing provisioning to
  happen implicitly in every authenticated request.

## Manual match simulation model

The administrator will control a simulated match, while team names and emblems represent
real teams. The simulation is not a claim that the match or result is real.

### Match data

Each match should store:

- League and season
- Home team ID
- Away team ID
- Kickoff time
- Match status
- Market odds
- Final winner (`home`, `draw`, `away`)
- Home goals
- Away goals
- Home corners
- Away corners
- Optional other statistics
- Admin who created or settled the match
- Creation and settlement timestamps

The admin chooses a simulation target (`home`, `draw`, or `away`). The server generates
goals during the live simulation and derives the final winner from those goals. The
target is enforced by the generated goal totals rather than by a manual result entry.

### Match events

For a richer official-looking match page, store match events separately:

- Goal
- Own goal
- Penalty
- Yellow card
- Red card
- Corner
- Half-time score
- Full-time score

The `match_events` table stores event minute, team, event type, detail, player, and
occurrence state. The live simulation's `events_json` also retains field position for
rendering the simulated field. Manual result setting is disabled; results come only
from goals added during the live simulation.

### Market simulation

The admin controls the match result and statistics. The platform can derive markets:

- 1X2: based on goals
- Exact score: based on goals
- Both teams to score
- Over/under goals
- Total corners
- Corner handicap
- Half-time/full-time

The initial implementation should only expose markets that are fully settled by the
stored match result. Do not offer markets whose result cannot be proven from the
simulation record.

### Team registry

Create a `teams` table containing:

- Canonical team name
- Short name
- Country
- League
- Primary emblem URL
- Optional alternate emblem URL
- External provider ID
- Active status
- Source and attribution

Use real team names and emblems only when the rights and source permit it. Prefer
official club-provided assets or a licensed football-data provider. Do not copy
copyrighted emblem files from unknown sites.

### Admin workflow

1. Admin selects a real team for home and away.
2. Admin enters league, kickoff, odds, and the simulation target.
3. Admin creates the scheduled match.
4. Admin starts the live simulation.
5. The server creates a deterministic event schedule and advances the match clock.
6. The UI shows countdown, minute, score, possession, event markers, and event history.
7. At full time, the server derives the result from the generated goal totals.
8. The selected target must have the most goals, or both teams must have equal goals
   for a draw.
9. The server atomically settles pending bets and marks the simulation settled.
10. Server writes audit records and the match page shows the final score/statistics.

The admin should not be able to edit a settled match without a separate correction
workflow. Corrections should create an audit entry and reverse/adjust affected bets
using a controlled process.

## Production storage strategy

### KYC documents

Current development storage:

- Private filesystem directory
- Random filenames
- No public static route
- Authenticated admin-only document endpoint
- Retention cleanup at startup

Production recommendation:

- Use a private Supabase Storage bucket or an S3-compatible private bucket.
- Keep the database record with:
  - Bucket and object key
  - Original filename
  - MIME type
  - File size
  - Consent timestamp
  - Retention deadline
  - Deletion timestamp
- Generate short-lived signed URLs only for authorized admins.
- Never expose permanent public URLs.
- Apply server-side MIME and size checks.
- Add malware scanning before an admin can view the file.
- Encrypt at rest and restrict bucket access to the server/service role.
- Delete the object and update the database record after retention expires.
- Log document access and KYC decisions.
- Keep KYC documents separate from public uploads.

Do not use the public `uploads/` directory in production.

### Team emblems

Recommended storage:

- Store team emblem files in a public CDN/object-storage bucket.
- Store the canonical CDN URL in the `teams` table.
- Serve optimized PNG/WebP/SVG assets through a CDN.
- Cache team assets and set long browser cache headers.
- Preserve attribution/source metadata in the database.
- Use official or licensed assets only.
- For a licensed football-data provider, store provider IDs and cache its logo URLs.
- If the provider's terms prohibit caching, proxy or link according to its policy.

Do not store team emblems in the private KYC bucket.

### Production database

The application already supports PostgreSQL. Production should use:

- Supabase Postgres for durable application records
- Private object storage for KYC documents
- Public CDN/object storage for team emblems
- Redis for shared rate limiting
- Firebase Auth for identity
- Vercel or another serverless host for the Express API

## Reached checkpoint

The repository has reached the core sportsbook implementation checkpoint:

- Account, wallet, Paystack, KYC, betting, booking-code, live-fixture, and admin flows
  are implemented.
- The admin can choose real leagues, teams, emblems, and player squads from API-Sports
  data, with the seeded demo fallback.
- Live simulations start, advance, and auto-finish without a manual result entry.
- Goals and other events are persisted in `match_events`; field positions remain in
  `events_json` for the match statistics page.
- League, team, and squad data refresh from API-Football with Football-Data.org
  fallback, then persist with local IDs; stale saved data is clearly reported when
  providers are unavailable.
- Simulations include scheduled in-game events and target-consistent generated goals;
  event processing and final settlement are recoverable and concurrency-safe.
- The public matches page shows only administrator-created matches.
- The match statistics page displays goals, corners, possession, event history, and
  the simulated field.

The next implementation phase is match-market definitions and settlement, followed by
production hardening and staging acceptance.

## Work plan

1. **Complete account provisioning**
   - Status: implemented; browser acceptance pending.
   - Add explicit provisioning endpoint and concurrency-safe user creation.
   - Add account creation audit event.

2. **Complete manual KYC**
   - Status: implemented locally; production storage pending.
   - Add private production object storage.
   - Add malware scanning and signed admin URLs.
   - Add retention cleanup scheduler.
   - Add KYC review checklist and rejection categories.

3. **Add team registry**
   - Status: live provider sync implemented; production provider acceptance and
     PostgreSQL migration `010` remain.
   - Added `leagues`, `teams`, and `players` tables with FK links from `matches`.
   - Admin syncs current leagues and teams from API-Football, falling back to Football-Data.org and then the saved database cache.
   - API-backed squad data is loaded on demand, normalized, and persisted; demo records are used only when no provider key is configured.
   - Admin match creation uses tenant-scoped database IDs rather than external provider IDs.

4. **Extend match simulation**
   - Status: complete.
   - Live simulation advances through a seeded, minute-based event schedule and auto-finishes after its duration.
   - Generated scorelines honor the selected simulation target; current squad players are used as scorers when available.
   - Automatically occurring and admin-added events are persisted in `match_events`; field position remains in `events_json`.
   - Event processing is transactional, and finished-but-unsettled matches are retried so a restart cannot strand bet settlement.
   - Manual result setting disabled (`405`); results come only from live goals.
   - Admin can delete finished matches via `DELETE /api/admin/matches/:id`.
   - New stats page `match-stats.html` shows goals, corners, possession, event tracker, and simulated field when a match is clicked.

5. **Add match markets**
   - Status: not started.
   - Add 1X2, exact score, over/under goals, BTTS, and corners.
   - Store market definitions and settle only supported markets.

6. **Strengthen payment production flow**
   - Status: live initialization verified; full flow pending.
   - Test callback and webhook verification.
   - Test real deposit and withdrawal in staging.
   - Add idempotency and reconciliation monitoring.

7. **Production deployment**
   - Status: not started.
   - Configure private KYC storage.
   - Configure public team-emblem CDN.
   - Configure production Firebase, Paystack, Postgres, Redis, and secrets.
   - Run staging acceptance and cutover.

## Readiness gates

- A verified Firebase user receives exactly one database account.
- KYC files are private, signed, scanned, and deleted after retention.
- Admin can approve/reject KYC with an audit trail.
- A settled match has immutable goals/corners and a winner derived from the live
  simulation's goal totals.
- A simulated match finishes with the selected target as the winner, or a draw
  when the target is `draw`.
- Live API fixtures appear only on the admin dashboard; public pages show
  administrator-created matches.
- A match correction cannot silently alter settlements.
- Team emblems are licensed, attributed, and served through a CDN.
- Every balance change has a unique ledger reference.
- Live and simulated match feeds are clearly separated.
- Full staging flow passes:
  register → verify email → deposit → KYC → bet → admin result → settlement →
  withdrawal.
