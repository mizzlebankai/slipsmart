const { AsyncLocalStorage } = require('node:async_hooks');
const { Pool, types } = require('pg');

const safeIntegerParser = (value) => {
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : value;
};

types.setTypeParser(20, safeIntegerParser);

const transactionContext = new AsyncLocalStorage();
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 1,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 30_000,
});

pool.on('error', (error) => {
  console.error('[postgres pool]', error.message);
});

const SERIAL_TABLES = new Set([
  'tenants',
  'users',
  'slips',
  'purchases',
  'ai_generations',
  'ledger_entries',
  'audit_logs',
  'invite_tokens',
  'provider_usage',
  'provider_config',
  'leagues',
  'teams',
  'players',
  'matches',
  'bets',
  'booking_codes',
  'kyc_submissions',
  'withdrawals',
]);

function toPostgresSql(sql) {
  let index = 0;
  let statement = sql.replace(/\?/g, () => `$${++index}`);
  const insert = statement.match(/^\s*INSERT\s+INTO\s+"?([a-z_]+)"?/i);
  if (insert && SERIAL_TABLES.has(insert[1].toLowerCase()) && !/\bRETURNING\b/i.test(statement)) {
    statement += ' RETURNING id';
  }
  return statement;
}

function query(sql, params) {
  const connection = transactionContext.getStore() || pool;
  return connection.query(toPostgresSql(sql), params);
}

function createStatement(sql) {
  return {
    async get(...params) {
      const result = await query(sql, params);
      return result.rows[0];
    },
    async all(...params) {
      const result = await query(sql, params);
      return result.rows;
    },
    async run(...params) {
      const result = await query(sql, params);
      return {
        changes: result.rowCount,
        lastInsertRowid: result.rows[0]?.id,
      };
    },
  };
}

async function transaction(callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await transactionContext.run(client, callback);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('[postgres rollback]', rollbackError.message);
    }
    throw error;
  } finally {
    client.release();
  }
}

async function initialize() {
  try {
    const migrations = await pool.query(
      `SELECT name FROM schema_migrations
       WHERE name = ANY($1::TEXT[])`,
      [['001_initial_postgres.sql', '002_ledger_currency_code.sql', '010_league_season.sql']]
    );
    const applied = new Set(migrations.rows.map((row) => row.name));
    const missing = ['001_initial_postgres.sql', '002_ledger_currency_code.sql', '010_league_season.sql']
      .filter((name) => !applied.has(name));
    if (missing.length) {
      throw new Error(`Apply the Postgres schema migrations (${missing.join(', ')}) with \`npm run migrate:postgres\` before starting the application.`);
    }
  } catch (error) {
    if (error.code === '42P01') {
      throw new Error('Postgres schema is not initialized. Run `npm run migrate:postgres` before starting the application.', {
        cause: error,
      });
    }
    throw error;
  }

  await transaction(async () => {
    const timestamp = Date.now();
    await query(
      `INSERT INTO tenants (name, slug, status, branding_json, created_at, updated_at)
       VALUES ('Default', 'default', 'active', '{}', $1, $1)
       ON CONFLICT (slug) DO NOTHING`,
      [timestamp]
    );
    const tenant = await query("SELECT id FROM tenants WHERE slug = 'default'");
    const tenantId = tenant.rows[0]?.id;
    if (!tenantId) throw new Error('The default tenant could not be initialized.');

    const initialSettings = [
      ['ai_credit_price_ghs', String(process.env.AI_CREDIT_PRICE_GHS || 15)],
      ['platform_ai_credit_pool', String(Math.max(0, Number(process.env.PLATFORM_AI_CREDIT_POOL) || 0))],
    ];
    for (const [key, value] of initialSettings) {
      await query(
        `INSERT INTO settings (key, value, updated_at, tenant_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (key, tenant_id) DO NOTHING`,
        [key, value, timestamp, tenantId]
      );
    }

    const providerDefaults = [
      ['groq', 1000],
      ['gemini', 30],
      ['api_football', 100],
      ['football_data', 1440],
    ];
    for (const [provider, dailyLimit] of providerDefaults) {
      await query(
        `INSERT INTO provider_config (provider, daily_limit, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (provider) DO NOTHING`,
        [provider, dailyLimit, new Date().toISOString()]
      );
    }
  });
}

const db = {
  prepare: createStatement,
  exec(sql) {
    if (/^\s*BEGIN(?:\s+IMMEDIATE)?\s*$/i.test(sql)) {
      throw new Error('Use db.transaction() for Postgres transactions.');
    }
    if (/^\s*(COMMIT|ROLLBACK)\s*$/i.test(sql)) {
      throw new Error('Transaction completion is managed by db.transaction().');
    }
    return query(sql, []);
  },
  transaction,
  initialize,
  close: () => pool.end(),
  getTenantBySlug(slug) {
    return db.prepare('SELECT * FROM tenants WHERE slug = ?').get(slug).then((tenant) => tenant || null);
  },
  getTenantByDomain(domain) {
    return db.prepare('SELECT * FROM tenants WHERE custom_domain = ?').get(domain).then((tenant) => tenant || null);
  },
  async createTenant({
    name,
    slug,
    customDomain = null,
    ownerUserId = null,
    status = 'active',
    branding = {},
  }) {
    if (!name || !slug) throw new Error('Tenant name and slug are required.');
    const timestamp = Date.now();
    const result = await db.prepare(
      `INSERT INTO tenants (name, slug, custom_domain, owner_user_id, status, branding_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(name, slug, customDomain, ownerUserId, status, JSON.stringify(branding), timestamp, timestamp);
    return db.prepare('SELECT * FROM tenants WHERE id = ?').get(result.lastInsertRowid);
  },
  listTenants() {
    return db.prepare('SELECT * FROM tenants ORDER BY created_at ASC, id ASC').all();
  },
};

module.exports = db;
