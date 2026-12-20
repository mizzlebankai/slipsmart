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
    type           TEXT NOT NULL CHECK (type IN ('sale', 'payout', 'ai_credit_purchase', 'ai_credit_usage', 'platform_fee', 'credit_allocation')),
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

  CREATE INDEX IF NOT EXISTS provider_usage_provider_date_idx
    ON provider_usage (provider, usage_date);
  CREATE INDEX IF NOT EXISTS provider_usage_tenant_date_idx
    ON provider_usage (tenant_id, usage_date);
  CREATE UNIQUE INDEX IF NOT EXISTS provider_usage_global_unique_idx
    ON provider_usage (provider, scope, usage_date) WHERE tenant_id IS NULL;
`);

addColumnIfMissing('ledger_entries', 'currency_code', 'TEXT');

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
