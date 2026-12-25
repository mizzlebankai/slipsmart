const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');
const { AsyncLocalStorage } = require('node:async_hooks');

const dataDir = path.join(__dirname, '..', '..', 'data');
const databasePath = process.env.SLIPSMART_DB_PATH || path.join(dataDir, 'slipsmart.db');
fs.mkdirSync(path.dirname(databasePath), { recursive: true });

const sqliteContext = new AsyncLocalStorage();
const sqliteConnection = new DatabaseSync(databasePath);
sqliteConnection.exec('PRAGMA busy_timeout = 5000');
const db = {
  prepare(sql) {
    return (sqliteContext.getStore() || sqliteConnection).prepare(sql.replace(/\s+FOR UPDATE\s*$/i, ''));
  },
  exec(sql) {
    return (sqliteContext.getStore() || sqliteConnection).exec(sql);
  },
  close() {
    return sqliteConnection.close();
  },
};

db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    firebase_uid  TEXT UNIQUE,
    email         TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    ai_credits    INTEGER NOT NULL DEFAULT 0,
    is_admin      INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    sid        TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS slips (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    title        TEXT NOT NULL,
    league       TEXT NOT NULL DEFAULT '',
    odds_summary TEXT NOT NULL DEFAULT '',
    price_ghs    REAL NOT NULL DEFAULT 0,
    description  TEXT NOT NULL DEFAULT '',
    content      TEXT NOT NULL DEFAULT '',
    is_active    INTEGER NOT NULL DEFAULT 1,
    created_at   INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS purchases (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slip_id    INTEGER REFERENCES slips(id) ON DELETE SET NULL,
    pack_id    TEXT,
    credits    INTEGER NOT NULL DEFAULT 0,
    reference  TEXT NOT NULL UNIQUE,
    amount     INTEGER NOT NULL DEFAULT 0,
    currency   TEXT NOT NULL DEFAULT 'GHS',
    status     TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    paid_at    INTEGER,
    receipt_sent_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS settings (
    key         TEXT NOT NULL,
    value       TEXT NOT NULL,
    updated_at  INTEGER NOT NULL DEFAULT 0,
    tenant_id   INTEGER NOT NULL REFERENCES tenants(id),
    PRIMARY KEY (key, tenant_id)
  );

  CREATE TABLE IF NOT EXISTS ai_generations (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filename    TEXT NOT NULL,
    result_json TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );
`);

function addColumnIfMissing(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((item) => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

addColumnIfMissing('users', 'firebase_uid', 'TEXT');
addColumnIfMissing('users', 'is_banned', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'status', "TEXT NOT NULL DEFAULT 'active'");
addColumnIfMissing('users', 'balance', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'kyc_status', "TEXT NOT NULL DEFAULT 'unverified'");
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_firebase_uid_idx ON users (firebase_uid) WHERE firebase_uid IS NOT NULL');
addColumnIfMissing('purchases', 'receipt_sent_at', 'INTEGER');

db.exec(`
  CREATE TABLE IF NOT EXISTS tenants (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    name           TEXT NOT NULL,
    slug           TEXT NOT NULL UNIQUE,
    custom_domain  TEXT UNIQUE,
    owner_user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
    status         TEXT NOT NULL DEFAULT 'active',
    branding_json  TEXT NOT NULL DEFAULT '{}',
    ai_credits     INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ledger_entries (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id      INTEGER NOT NULL REFERENCES tenants(id),
    user_id        INTEGER NOT NULL REFERENCES users(id),
    type           TEXT NOT NULL CHECK (type IN (
      'sale', 'payout', 'ai_credit_purchase', 'ai_credit_usage', 'platform_fee',
      'credit_allocation', 'registration_bonus', 'deposit', 'bet_stake', 'bet_payout',
      'withdrawal_hold', 'withdrawal_refund', 'admin_adjustment'
    )),
    amount         INTEGER NOT NULL,
    balance_after  INTEGER NOT NULL,
    currency_code  TEXT,
    reference      TEXT NOT NULL UNIQUE,
    metadata_json  TEXT NOT NULL DEFAULT '{}',
    created_at     INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
    tenant_id       INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
    action          TEXT NOT NULL,
    target_type     TEXT NOT NULL,
    target_id       TEXT,
    metadata_json   TEXT NOT NULL DEFAULT '{}',
    ip              TEXT,
    created_at      INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS invite_tokens (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash  TEXT NOT NULL UNIQUE,
    expires_at  INTEGER NOT NULL,
    used_at     INTEGER,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS provider_usage (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    provider      TEXT NOT NULL,
    scope         TEXT NOT NULL CHECK (scope IN ('global', 'tenant')),
    tenant_id     INTEGER,
    usage_date    TEXT NOT NULL,
    request_count INTEGER NOT NULL DEFAULT 0,
    error_count   INTEGER NOT NULL DEFAULT 0,
    last_error    TEXT,
    last_reset_at TEXT NOT NULL,
    UNIQUE (provider, scope, tenant_id, usage_date)
  );

  CREATE TABLE IF NOT EXISTS provider_config (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    provider    TEXT NOT NULL UNIQUE,
    daily_limit INTEGER NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,
    updated_at  TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS payment_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    purpose TEXT NOT NULL CHECK (purpose IN ('registration', 'deposit')),
    amount INTEGER NOT NULL,
    currency TEXT NOT NULL,
    reference TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending',
    paystack_transaction_id TEXT,
    paid_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS leagues (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id   INTEGER NOT NULL REFERENCES tenants(id),
    name        TEXT NOT NULL,
    country     TEXT NOT NULL DEFAULT '',
    logo        TEXT NOT NULL DEFAULT '',
    api_id      TEXT NOT NULL DEFAULT '',
    season      INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS teams (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id   INTEGER NOT NULL REFERENCES tenants(id),
    league_id   INTEGER NOT NULL REFERENCES leagues(id),
    name        TEXT NOT NULL,
    short_name  TEXT NOT NULL DEFAULT '',
    country     TEXT NOT NULL DEFAULT '',
    logo        TEXT NOT NULL DEFAULT '',
    api_id      TEXT NOT NULL DEFAULT '',
    active      INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS players (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id     INTEGER NOT NULL REFERENCES tenants(id),
    team_id       INTEGER NOT NULL REFERENCES teams(id),
    name          TEXT NOT NULL,
    position      TEXT NOT NULL DEFAULT '',
    jersey_number TEXT NOT NULL DEFAULT '',
    api_id        TEXT NOT NULL DEFAULT '',
    active        INTEGER NOT NULL DEFAULT 1,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS match_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id     INTEGER NOT NULL REFERENCES tenants(id),
    match_id      INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    minute        INTEGER NOT NULL DEFAULT 0,
    type          TEXT NOT NULL DEFAULT '',
    team          TEXT NOT NULL DEFAULT '' CHECK (team IN ('home', 'away')),
    player_id     INTEGER,
    player_name   TEXT NOT NULL DEFAULT '',
    detail        TEXT NOT NULL DEFAULT '',
    occurred      INTEGER NOT NULL DEFAULT 1,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS matches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    league_id INTEGER REFERENCES leagues(id),
    home_team TEXT NOT NULL,
    away_team TEXT NOT NULL,
    home_team_id INTEGER REFERENCES teams(id),
    away_team_id INTEGER REFERENCES teams(id),
    home_odds INTEGER NOT NULL,
    draw_odds INTEGER NOT NULL,
    away_odds INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'live', 'finished')),
    result TEXT CHECK (result IN ('home', 'draw', 'away')),
    kickoff_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    stake INTEGER NOT NULL,
    total_odds INTEGER NOT NULL,
    potential_payout INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'won', 'lost')),
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bet_legs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bet_id INTEGER NOT NULL REFERENCES bets(id) ON DELETE CASCADE,
    match_id INTEGER NOT NULL REFERENCES matches(id),
    selection TEXT NOT NULL CHECK (selection IN ('home', 'draw', 'away')),
    odds INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'won', 'lost')),
    UNIQUE (bet_id, match_id)
  );

  CREATE TABLE IF NOT EXISTS booking_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    code TEXT NOT NULL UNIQUE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS booking_code_legs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    booking_code_id INTEGER NOT NULL REFERENCES booking_codes(id) ON DELETE CASCADE,
    match_id INTEGER NOT NULL REFERENCES matches(id),
    selection TEXT NOT NULL CHECK (selection IN ('home', 'draw', 'away')),
    odds INTEGER NOT NULL,
    UNIQUE (booking_code_id, match_id)
  );

  CREATE TABLE IF NOT EXISTS kyc_submissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    document_path TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'rejected')),
    rejection_reason TEXT,
    created_at INTEGER NOT NULL,
    reviewed_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS withdrawals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount INTEGER NOT NULL,
    currency TEXT NOT NULL,
    reference TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed')),
    transfer_code TEXT,
    created_at INTEGER NOT NULL,
    completed_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS matches_tenant_status_idx ON matches (tenant_id, status);
  CREATE INDEX IF NOT EXISTS bets_user_status_idx ON bets (user_id, status);
  CREATE INDEX IF NOT EXISTS payment_events_user_idx ON payment_events (user_id, purpose);
  CREATE INDEX IF NOT EXISTS withdrawals_user_status_idx ON withdrawals (user_id, status);

  CREATE INDEX IF NOT EXISTS provider_usage_provider_date_idx
    ON provider_usage (provider, usage_date);
  CREATE INDEX IF NOT EXISTS provider_usage_tenant_date_idx
    ON provider_usage (tenant_id, usage_date);
  CREATE UNIQUE INDEX IF NOT EXISTS provider_usage_global_unique_idx
    ON provider_usage (provider, scope, usage_date) WHERE tenant_id IS NULL;
`);

addColumnIfMissing('kyc_submissions', 'document_type', 'TEXT');
addColumnIfMissing('kyc_submissions', 'full_name', 'TEXT');
addColumnIfMissing('kyc_submissions', 'date_of_birth', 'TEXT');
addColumnIfMissing('kyc_submissions', 'original_filename', 'TEXT');
addColumnIfMissing('kyc_submissions', 'mime_type', 'TEXT');
addColumnIfMissing('kyc_submissions', 'file_size', 'INTEGER');
addColumnIfMissing('kyc_submissions', 'consent_at', 'INTEGER');
addColumnIfMissing('kyc_submissions', 'retention_until', 'INTEGER');
addColumnIfMissing('kyc_submissions', 'deleted_at', 'INTEGER');
addColumnIfMissing('matches', 'league', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('matches', 'home_team_logo', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('matches', 'away_team_logo', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('matches', 'home_goals', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('matches', 'away_goals', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('matches', 'home_corners', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('matches', 'away_corners', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('matches', 'minute', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('matches', 'activity', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('matches', 'scorer', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('matches', 'simulation_started_at', 'INTEGER');
addColumnIfMissing('matches', 'simulation_duration_ms', 'INTEGER');
addColumnIfMissing('matches', 'events_json', "TEXT NOT NULL DEFAULT '[]'");
addColumnIfMissing('matches', 'home_possession', 'INTEGER NOT NULL DEFAULT 50');
addColumnIfMissing('matches', 'away_possession', 'INTEGER NOT NULL DEFAULT 50');
addColumnIfMissing('matches', 'simulation_settled', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('matches', 'simulation_target', "TEXT NOT NULL DEFAULT 'draw'");
addColumnIfMissing('leagues', 'season', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('matches', 'league_id', 'INTEGER');
addColumnIfMissing('matches', 'home_team_id', 'INTEGER');
addColumnIfMissing('matches', 'away_team_id', 'INTEGER');
addColumnIfMissing('ledger_entries', 'currency_code', 'TEXT');

db.exec('CREATE INDEX IF NOT EXISTS matches_league_id_idx ON matches (league_id)');
db.exec('CREATE INDEX IF NOT EXISTS matches_home_team_id_idx ON matches (home_team_id)');
db.exec('CREATE INDEX IF NOT EXISTS matches_away_team_id_idx ON matches (away_team_id)');
db.exec('CREATE INDEX IF NOT EXISTS teams_league_id_idx ON teams (league_id)');
db.exec('CREATE INDEX IF NOT EXISTS players_team_id_idx ON players (team_id)');
db.exec('CREATE INDEX IF NOT EXISTS match_events_match_id_idx ON match_events (match_id)');
db.exec('CREATE INDEX IF NOT EXISTS match_events_match_minute_idx ON match_events (match_id, minute)');

const ledgerSchema = db.prepare(
  "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ledger_entries'"
).get()?.sql || '';
if (!ledgerSchema.includes('registration_bonus')) {
  db.exec(`
    BEGIN;
    CREATE TABLE ledger_entries_sportsbook_migration (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id      INTEGER NOT NULL REFERENCES tenants(id),
      user_id        INTEGER NOT NULL REFERENCES users(id),
      type           TEXT NOT NULL CHECK (type IN (
        'sale', 'payout', 'ai_credit_purchase', 'ai_credit_usage', 'platform_fee',
        'credit_allocation', 'registration_bonus', 'deposit', 'bet_stake', 'bet_payout',
        'withdrawal_hold', 'withdrawal_refund', 'admin_adjustment'
      )),
      amount         INTEGER NOT NULL,
      balance_after  INTEGER NOT NULL,
      currency_code  TEXT,
      reference      TEXT NOT NULL UNIQUE,
      metadata_json  TEXT NOT NULL DEFAULT '{}',
      created_at     INTEGER NOT NULL
    );
    INSERT INTO ledger_entries_sportsbook_migration
      (id, tenant_id, user_id, type, amount, balance_after, currency_code, reference, metadata_json, created_at)
    SELECT id, tenant_id, user_id, type, amount, balance_after, currency_code, reference, metadata_json, created_at
    FROM ledger_entries;
    DROP TABLE ledger_entries;
    ALTER TABLE ledger_entries_sportsbook_migration RENAME TO ledger_entries;
    COMMIT;
  `);
}

const providerDefaults = [
  ['groq', 1000],
  ['gemini', 30],
  ['api_football', 100],
  ['football_data', 1440],
];
const seedProviderConfig = db.prepare(
  `INSERT INTO provider_config (provider, daily_limit, updated_at)
   VALUES (?, ?, ?)
   ON CONFLICT(provider) DO NOTHING`
);
for (const [provider, dailyLimit] of providerDefaults) {
  seedProviderConfig.run(provider, dailyLimit, new Date().toISOString());
}

addColumnIfMissing('tenants', 'ai_credits', 'INTEGER NOT NULL DEFAULT 0');
addColumnIfMissing('users', 'role', "TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('superadmin', 'subadmin', 'user'))");
for (const table of ['users', 'slips', 'purchases', 'ai_generations', 'settings']) {
  addColumnIfMissing(table, 'tenant_id', 'INTEGER REFERENCES tenants(id)');
}

const now = Date.now();
db.prepare(
  `INSERT INTO tenants (name, slug, status, branding_json, created_at, updated_at)
   VALUES (?, 'default', 'active', '{}', ?, ?)
   ON CONFLICT(slug) DO NOTHING`
).run('Default', now, now);

const defaultTenant = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get();
for (const table of ['users', 'slips', 'purchases', 'ai_generations', 'settings']) {
  db.prepare(`UPDATE ${table} SET tenant_id = ? WHERE tenant_id IS NULL`).run(defaultTenant.id);
  if (table !== 'settings') db.exec(`CREATE INDEX IF NOT EXISTS ${table}_tenant_id_idx ON ${table} (tenant_id)`);
}

const settingsPrimaryKey = db.prepare('PRAGMA table_info(settings)').all()
  .filter((column) => column.pk)
  .sort((a, b) => a.pk - b.pk)
  .map((column) => column.name);
if (settingsPrimaryKey.length !== 2 || settingsPrimaryKey[0] !== 'key' || settingsPrimaryKey[1] !== 'tenant_id') {
  db.exec(`
    BEGIN;
    CREATE TABLE settings_tenant_migration (
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT 0,
      tenant_id INTEGER NOT NULL REFERENCES tenants(id),
      PRIMARY KEY (key, tenant_id)
    );
    INSERT INTO settings_tenant_migration (key, value, updated_at, tenant_id)
      SELECT key, value, updated_at, tenant_id FROM settings;
    DROP TABLE settings;
    ALTER TABLE settings_tenant_migration RENAME TO settings;
      COMMIT;
  `);
}
db.exec('CREATE INDEX IF NOT EXISTS settings_tenant_id_idx ON settings (tenant_id)');
for (const table of ['ledger_entries', 'audit_logs']) {
  db.exec(`CREATE INDEX IF NOT EXISTS ${table}_tenant_id_idx ON ${table} (tenant_id)`);
}

const defaultAiCreditPrice = String(process.env.AI_CREDIT_PRICE_GHS || 15);
const existingSetting = db.prepare('SELECT value FROM settings WHERE key = ? AND tenant_id = ?').get('ai_credit_price_ghs', defaultTenant.id);
if (!existingSetting) {
  db.prepare('INSERT INTO settings (key, value, updated_at, tenant_id) VALUES (?, ?, ?, ?)')
    .run('ai_credit_price_ghs', defaultAiCreditPrice, Date.now(), defaultTenant.id);
}
const initialPlatformCreditPool = String(Math.max(0, Number(process.env.PLATFORM_AI_CREDIT_POOL) || 0));
const existingPlatformPool = db.prepare('SELECT value FROM settings WHERE key = ? AND tenant_id = ?')
  .get('platform_ai_credit_pool', defaultTenant.id);
if (!existingPlatformPool) {
  db.prepare('INSERT INTO settings (key, value, updated_at, tenant_id) VALUES (?, ?, ?, ?)')
    .run('platform_ai_credit_pool', initialPlatformCreditPool, Date.now(), defaultTenant.id);
}

function getTenantBySlug(slug) {
  return db.prepare('SELECT * FROM tenants WHERE slug = ?').get(slug) || null;
}

function getTenantByDomain(domain) {
  return db.prepare('SELECT * FROM tenants WHERE custom_domain = ?').get(domain) || null;
}

function createTenant({
  name,
  slug,
  customDomain = null,
  ownerUserId = null,
  status = 'active',
  branding = {},
}) {
  if (!name || !slug) throw new Error('Tenant name and slug are required.');
  const timestamp = Date.now();
  const result = db.prepare(
    `INSERT INTO tenants (name, slug, custom_domain, owner_user_id, status, branding_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(name, slug, customDomain, ownerUserId, status, JSON.stringify(branding), timestamp, timestamp);
  return db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(result.lastInsertRowid));
}

function listTenants() {
  return db.prepare('SELECT * FROM tenants ORDER BY created_at ASC, id ASC').all();
}

async function transaction(callback) {
  const connection = new DatabaseSync(databasePath);
  let started = false;
  try {
    connection.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE');
    started = true;
    const result = await sqliteContext.run(connection, callback);
    connection.exec('COMMIT');
    started = false;
    return result;
  } catch (error) {
    if (started) connection.exec('ROLLBACK');
    throw error;
  } finally {
    connection.close();
  }
}

Object.assign(db, {
  getTenantBySlug,
  getTenantByDomain,
  createTenant,
  listTenants,
  transaction,
  initialize: async () => {},
});

module.exports = db;
