const db = require('../db');

const DEFAULT_PROVIDER_SCOPE = 'global';

function today() {
  return new Date().toISOString().slice(0, 10);
}

function validateKey(provider, scope, tenantId) {
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new TypeError('Provider must be a non-empty string.');
  }
  if (scope !== 'global' && scope !== 'tenant') {
    throw new TypeError("Scope must be either 'global' or 'tenant'.");
  }
  if (scope === 'global' && tenantId !== null) {
    throw new TypeError('Global provider usage must not have a tenant ID.');
  }
  if (scope === 'tenant' && (!Number.isSafeInteger(tenantId) || tenantId <= 0)) {
    throw new TypeError('Tenant-scoped provider usage requires a positive integer tenant ID.');
  }
}

function validateDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new TypeError('Usage date must be a valid ISO date in YYYY-MM-DD format.');
  }
  const parsedDate = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
    throw new TypeError('Usage date must be a valid ISO date in YYYY-MM-DD format.');
  }
  return date;
}

async function ensureUsage(provider, scope, tenantId, date = today()) {
  validateKey(provider, scope, tenantId);
  const usageDate = validateDate(date);
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO provider_usage
      (provider, scope, tenant_id, usage_date, request_count, error_count, last_error, last_reset_at)
     VALUES (?, ?, ?, ?, 0, 0, NULL, ?)
     ON CONFLICT DO NOTHING`
  ).run(provider, scope, tenantId, usageDate, now);

  return db.prepare(
    `SELECT * FROM provider_usage
     WHERE provider = ? AND scope = ? AND tenant_id IS NOT DISTINCT FROM ? AND usage_date = ?`
  ).get(provider, scope, tenantId, usageDate);
}

async function getUsage(provider, scope = DEFAULT_PROVIDER_SCOPE, tenantId = null, date = today()) {
  return ensureUsage(provider, scope, tenantId, date);
}

async function incrementUsage(provider, scope = DEFAULT_PROVIDER_SCOPE, tenantId = null) {
  validateKey(provider, scope, tenantId);
  const usageDate = today();
  const now = new Date().toISOString();
  const conflict = tenantId === null
    ? 'ON CONFLICT (provider, scope, usage_date) WHERE tenant_id IS NULL DO UPDATE SET request_count = provider_usage.request_count + 1'
    : 'ON CONFLICT (provider, scope, tenant_id, usage_date) DO UPDATE SET request_count = provider_usage.request_count + 1';
  await db.prepare(
    `INSERT INTO provider_usage
      (provider, scope, tenant_id, usage_date, request_count, error_count, last_error, last_reset_at)
     VALUES (?, ?, ?, ?, 1, 0, NULL, ?)
     ${conflict}`
  ).run(provider, scope, tenantId, usageDate, now);

  return getUsage(provider, scope, tenantId, usageDate);
}

async function recordError(provider, scope = DEFAULT_PROVIDER_SCOPE, tenantId = null, errorMessage) {
  validateKey(provider, scope, tenantId);
  if (errorMessage === undefined || errorMessage === null) {
    throw new TypeError('An error message is required.');
  }
  const usageDate = today();
  const now = new Date().toISOString();
  const message = errorMessage instanceof Error ? errorMessage.message : String(errorMessage);
  const conflict = tenantId === null
    ? `ON CONFLICT (provider, scope, usage_date) WHERE tenant_id IS NULL DO UPDATE SET
       error_count = provider_usage.error_count + 1,
       last_error = excluded.last_error`
    : `ON CONFLICT (provider, scope, tenant_id, usage_date) DO UPDATE SET
       error_count = provider_usage.error_count + 1,
       last_error = excluded.last_error`;
  await db.prepare(
    `INSERT INTO provider_usage
      (provider, scope, tenant_id, usage_date, request_count, error_count, last_error, last_reset_at)
     VALUES (?, ?, ?, ?, 0, 1, ?, ?)
     ${conflict}`
  ).run(provider, scope, tenantId, usageDate, message, now);

  return getUsage(provider, scope, tenantId, usageDate);
}

async function getDailyLimit(provider) {
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new TypeError('Provider must be a non-empty string.');
  }
  const config = await db.prepare('SELECT daily_limit FROM provider_config WHERE provider = ?')
    .get(provider);
  return config?.daily_limit ?? null;
}

async function setDailyLimit(provider, limit) {
  if (typeof provider !== 'string' || provider.trim() === '') {
    throw new TypeError('Provider must be a non-empty string.');
  }
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new TypeError('Daily limit must be a non-negative integer.');
  }
  const updatedAt = new Date().toISOString();
  await db.prepare(
    `INSERT INTO provider_config (provider, daily_limit, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(provider) DO UPDATE SET
       daily_limit = excluded.daily_limit,
       updated_at = excluded.updated_at`
  ).run(provider, limit, updatedAt);
  return db.prepare('SELECT * FROM provider_config WHERE provider = ?').get(provider);
}

async function isProviderAvailable(provider, scope = DEFAULT_PROVIDER_SCOPE, tenantId = null) {
  const usage = await getUsage(provider, scope, tenantId);
  const config = await db.prepare('SELECT daily_limit, enabled FROM provider_config WHERE provider = ?')
    .get(provider);
  return Boolean(config && config.enabled === 1 && usage.request_count < config.daily_limit);
}

module.exports = {
  getUsage,
  incrementUsage,
  recordError,
  isProviderAvailable,
  getDailyLimit,
  setDailyLimit,
};
