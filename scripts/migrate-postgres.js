const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

require('dotenv').config();

async function run() {
  if (!process.env.DIRECT_URL) {
    throw new Error('Set DIRECT_URL to the direct Supabase Postgres connection string.');
  }

  const pool = new Pool({
    connectionString: process.env.DIRECT_URL,
    max: 1,
  });

  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const migrationsDirectory = path.join(__dirname, '..', 'migrations');
    const migrations = fs.readdirSync(migrationsDirectory)
      .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
      .sort();

    for (const name of migrations) {
      const existing = await pool.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
      if (existing.rowCount) {
        console.log(`Already applied: ${name}`);
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDirectory, name), 'utf8');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        await client.query('COMMIT');
        console.log(`Applied: ${name}`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${name} failed: ${error.message}`, { cause: error });
      } finally {
        client.release();
      }
    }
  } finally {
    await pool.end();
  }
}

run().catch((error) => {
  console.error('[postgres migration]', error);
  process.exitCode = 1;
});
