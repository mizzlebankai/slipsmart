const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { Pool } = require('pg');

require('dotenv').config();

const TABLES = [
  'tenants',
  'users',
  'sessions',
  'slips',
  'purchases',
  'settings',
  'ai_generations',
  'ledger_entries',
  'audit_logs',
  'invite_tokens',
  'provider_config',
  'provider_usage',
];

function insertStatement(table, columns) {
  const names = columns.map((column) => `"${column}"`).join(', ');
  const values = columns.map((_, index) => `$${index + 1}`).join(', ');
  return `INSERT INTO "${table}" (${names}) VALUES (${values})`;
}

async function run() {
  const databaseUrl = process.env.DIRECT_URL || process.env.DATABASE_URL;
  if (!process.argv.includes('--apply')) {
    throw new Error('This imports application data. Review the plan and pass --apply to confirm.');
  }
  if (!databaseUrl) {
    throw new Error('Set DIRECT_URL to the target Supabase Postgres connection string.');
  }

  const sqlitePath = process.env.SLIPSMART_DB_PATH || path.join(__dirname, '..', 'data', 'slipsmart.db');
  const source = new DatabaseSync(sqlitePath, { readOnly: true });
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
  });

  try {
    const migrations = await pool.query(
      `SELECT name FROM schema_migrations
       WHERE name = ANY($1::TEXT[])`,
      [['001_initial_postgres.sql', '002_ledger_currency_code.sql']]
    );
    const applied = new Set(migrations.rows.map((row) => row.name));
    const missing = ['001_initial_postgres.sql', '002_ledger_currency_code.sql']
      .filter((name) => !applied.has(name));
    if (missing.length) {
      throw new Error(`Apply Postgres migrations (${missing.join(', ')}) before importing SQLite data.`);
    }

    const counts = new Map();
    for (const table of TABLES) {
      const sourceCount = source.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get().count;
      const destination = await pool.query(`SELECT COUNT(*)::INTEGER AS count FROM "${table}"`);
      if (destination.rows[0].count !== 0) {
        throw new Error(`Target table "${table}" is not empty; refusing to merge or overwrite data.`);
      }
      counts.set(table, sourceCount);
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const table of TABLES) {
        const rows = source.prepare(`SELECT * FROM "${table}"`).all();
        for (const row of rows) {
          const columns = Object.keys(row);
          const values = columns.map((column) => {
            if (table === 'tenants' && column === 'owner_user_id') return null;
            if (table === 'ledger_entries' && column === 'currency_code') {
              const metadata = JSON.parse(row.metadata_json || '{}');
              return row.currency_code ?? (metadata.currency ? String(metadata.currency).toUpperCase() : null);
            }
            return row[column];
          });
          if (table === 'ledger_entries' && !columns.includes('currency_code')) {
            const metadata = JSON.parse(row.metadata_json || '{}');
            columns.push('currency_code');
            values.push(metadata.currency ? String(metadata.currency).toUpperCase() : null);
          }
          await client.query(insertStatement(table, columns), values);
        }
        console.log(`Imported ${rows.length} rows from ${table}.`);
      }

      for (const tenant of source.prepare('SELECT id, owner_user_id FROM tenants WHERE owner_user_id IS NOT NULL').all()) {
        await client.query('UPDATE tenants SET owner_user_id = $1 WHERE id = $2', [
          tenant.owner_user_id,
          tenant.id,
        ]);
      }

      for (const table of TABLES) {
        if (table === 'sessions' || table === 'settings') continue;
        await client.query(
          `SELECT setval(pg_get_serial_sequence($1, 'id'), GREATEST(COALESCE(MAX(id), 1), 1), COUNT(*) > 0) FROM "${table}"`,
          [table]
        );
      }

      for (const table of TABLES) {
        const result = await client.query(`SELECT COUNT(*)::INTEGER AS count FROM "${table}"`);
        if (result.rows[0].count !== counts.get(table)) {
          throw new Error(`Row count mismatch for ${table}: expected ${counts.get(table)}, got ${result.rows[0].count}.`);
        }
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    console.log('SQLite import completed and all table counts match.');
  } finally {
    source.close();
    await pool.end();
  }
}

run().catch((error) => {
  console.error('[sqlite to postgres import]', error);
  process.exitCode = 1;
});
