const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../session');
const { requireRole, signImpersonationToken } = require('../middleware/tenant');
const firebase = require('../services/firebase');

const router = express.Router();
const INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_PAGE_SIZE = 100;
const PLATFORM_TENANT_SLUG = 'default';
const PROVIDERS = ['groq', 'gemini', 'api_football', 'football_data'];

router.use(requireAuth, requireRole('superadmin'));

async function recordAudit(req, { tenantId = null, action, targetType, targetId = null, metadata = {} }) {
  await db.prepare(
    `INSERT INTO audit_logs
      (actor_user_id, tenant_id, action, target_type, target_id, metadata_json, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    req.user.id,
    tenantId,
    action,
    targetType,
    targetId === null ? null : String(targetId),
    JSON.stringify(metadata),
    req.ip || null,
    Date.now()
  );
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

function parseBranding(value) {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('branding_json must be a JSON object.');
    return JSON.stringify(parsed);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('branding_json must be a JSON object.');
  return JSON.stringify(value);
}

function publicTenant(tenant) {
  let branding = {};
  try {
    branding = JSON.parse(tenant.branding_json || '{}');
  } catch {
    branding = {};
  }
  return { ...tenant, branding_json: branding };
}

function validUsageDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

router.get('/provider-usage', async (req, res) => {
  const date = req.query.date === undefined
    ? new Date().toISOString().slice(0, 10)
    : req.query.date;
  if (!validUsageDate(date)) return res.status(400).json({ error: 'date must be a valid YYYY-MM-DD date.' });

  const configs = await db.prepare(
    'SELECT provider, daily_limit, enabled FROM provider_config ORDER BY provider'
  ).all();
  const usage = await db.prepare(
    `SELECT u.provider, u.scope, u.tenant_id, t.name AS tenant_name,
      u.request_count, u.error_count, u.last_error, u.last_reset_at
     FROM provider_usage u
     LEFT JOIN tenants t ON t.id = u.tenant_id
     WHERE u.usage_date = ?
     ORDER BY u.provider, u.scope, t.name, u.tenant_id`
  ).all(date);

  res.json({
    date,
    providers: configs.map((config) => ({
      ...config,
      enabled: config.enabled === 1,
      global: usage.find((row) => row.provider === config.provider && row.scope === 'global') || {
        request_count: 0,
        error_count: 0,
        last_error: null,
      },
      tenants: usage.filter((row) => row.provider === config.provider && row.scope === 'tenant'),
    })),
  });
});

router.patch('/provider-config/:provider', async (req, res) => {
  const { provider } = req.params;
  if (!PROVIDERS.includes(provider)) return res.status(404).json({ error: 'Unknown provider.' });
  const hasDailyLimit = Object.hasOwn(req.body || {}, 'daily_limit');
  const hasEnabled = Object.hasOwn(req.body || {}, 'enabled');
  if (!hasDailyLimit && !hasEnabled) {
    return res.status(400).json({ error: 'Provide daily_limit or enabled.' });
  }

  const dailyLimit = req.body.daily_limit;
  const enabledValue = req.body.enabled;
  if (hasDailyLimit && (!Number.isSafeInteger(dailyLimit) || dailyLimit < 0)) {
    return res.status(400).json({ error: 'daily_limit must be a non-negative integer.' });
  }
  if (hasEnabled && ![true, false, 0, 1].includes(enabledValue)) {
    return res.status(400).json({ error: 'enabled must be a boolean or 0/1.' });
  }

  const previous = await db.prepare(
    'SELECT provider, daily_limit, enabled FROM provider_config WHERE provider = ?'
  ).get(provider);
  const nextDailyLimit = hasDailyLimit ? dailyLimit : previous?.daily_limit ?? 0;
  const nextEnabled = hasEnabled
    ? (enabledValue === true || enabledValue === 1 ? 1 : 0)
    : previous?.enabled ?? 1;
  const updatedAt = new Date().toISOString();

  await db.transaction(async () => {
    await db.prepare(
      `INSERT INTO provider_config (provider, daily_limit, enabled, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET
         daily_limit = excluded.daily_limit,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`
    ).run(provider, nextDailyLimit, nextEnabled, updatedAt);
    await recordAudit(req, {
      action: 'provider.config.update',
      targetType: 'provider_config',
      targetId: provider,
      metadata: {
        before: previous ? { daily_limit: previous.daily_limit, enabled: previous.enabled === 1 } : null,
        after: { daily_limit: nextDailyLimit, enabled: nextEnabled === 1 },
      },
    });
  });

  res.json({
    provider,
    daily_limit: nextDailyLimit,
    enabled: nextEnabled === 1,
    updated_at: updatedAt,
  });
});

router.get('/provider-health', async (req, res) => {
  const date = new Date().toISOString().slice(0, 10);
  const configs = await db.prepare(
    'SELECT provider, daily_limit, enabled FROM provider_config'
  ).all();
  const usages = await db.prepare(
    `SELECT provider, request_count, last_error
     FROM provider_usage
     WHERE scope = 'global' AND tenant_id IS NULL AND usage_date = ?`
  ).all(date);
  const configByProvider = new Map(configs.map((config) => [config.provider, config]));
  const usageByProvider = new Map(usages.map((row) => [row.provider, row]));
  const health = Object.fromEntries(PROVIDERS.map((provider) => {
    const config = configByProvider.get(provider);
    const usage = usageByProvider.get(provider);
    if (!config || config.enabled !== 1) return [provider, 'disabled'];
    const lastError = String(usage?.last_error || '');
    const quotaFailure = /quota|rate[\s-]?limit|capacity/i.test(lastError);
    if ((usage?.request_count ?? 0) >= config.daily_limit || quotaFailure) {
      return [provider, 'exhausted'];
    }
    return [provider, 'ok'];
  }));
  res.json(health);
});

router.get('/tenants', async (req, res) => {
  const tenants = await db.prepare(
    `SELECT t.*,
      (SELECT u.name FROM users u WHERE u.id = t.owner_user_id AND u.tenant_id = t.id) AS owner_name,
      (SELECT u.email FROM users u WHERE u.id = t.owner_user_id AND u.tenant_id = t.id) AS owner_email,
      (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id) AS users,
      (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id AND u.is_banned = 0) AS active_users,
      (SELECT COUNT(*) FROM slips s WHERE s.tenant_id = t.id) AS slips,
      (SELECT COUNT(*) FROM purchases p WHERE p.tenant_id = t.id) AS purchases,
      (SELECT COALESCE(SUM(p.amount), 0) FROM purchases p WHERE p.tenant_id = t.id AND p.status = 'completed') AS revenue_minor_units,
      (SELECT COUNT(*) FROM ai_generations g WHERE g.tenant_id = t.id) AS ai_generations,
      CASE
        WHEN (SELECT COUNT(*) FROM ai_generations g WHERE g.tenant_id = t.id)
          >= (SELECT COALESCE(SUM(ABS(l.amount)), 0) FROM ledger_entries l WHERE l.tenant_id = t.id AND l.type = 'ai_credit_usage')
        THEN (SELECT COUNT(*) FROM ai_generations g WHERE g.tenant_id = t.id)
        ELSE (SELECT COALESCE(SUM(ABS(l.amount)), 0) FROM ledger_entries l WHERE l.tenant_id = t.id AND l.type = 'ai_credit_usage')
      END AS ai_credits_used
     FROM tenants t ORDER BY t.created_at DESC, t.id DESC`
  ).all();
  res.json({
    tenants: tenants.map((tenant) => ({
      ...publicTenant(tenant),
      revenue: {
        minorUnits: tenant.revenue_minor_units,
        currency: 'GHS',
        ghs: tenant.revenue_minor_units / 100,
      },
      counts: {
        users: tenant.users,
        active_users: tenant.active_users,
        slips: tenant.slips,
        purchases: tenant.purchases,
        ai_generations: tenant.ai_generations,
        ai_credits_used: tenant.ai_credits_used,
      },
    })),
  });
});

router.post('/tenants', async (req, res, next) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const slug = typeof req.body?.slug === 'string' ? req.body.slug.trim().toLowerCase() : '';
  const ownerEmail = typeof req.body?.owner_email === 'string' ? req.body.owner_email.trim().toLowerCase() : '';
  const ownerName = typeof req.body?.owner_name === 'string' ? req.body.owner_name.trim() : '';
  if (!name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail) || !ownerName) {
    return res.status(400).json({ error: 'Provide a tenant name, valid slug, owner_email, and owner_name.' });
  }
  if (await db.prepare('SELECT id FROM users WHERE email = ?').get(ownerEmail)) {
    return res.status(409).json({ error: 'An account with that owner email already exists.' });
  }

  const now = Date.now();
  const inviteToken = crypto.randomBytes(32).toString('base64url');
  const inviteHash = crypto.createHash('sha256').update(inviteToken).digest('hex');
  let tenantId;
  let ownerUserId;
  try {
    await db.transaction(async () => {
      const tenantResult = await db.prepare(
        `INSERT INTO tenants (name, slug, status, branding_json, created_at, updated_at)
         VALUES (?, ?, 'active', '{}', ?, ?)`
      ).run(name, slug, now, now);
      tenantId = Number(tenantResult.lastInsertRowid);

      const initialPassword = crypto.randomBytes(32).toString('hex');
      const ownerResult = await db.prepare(
        `INSERT INTO users (email, name, password_hash, is_admin, role, ai_credits, created_at, tenant_id)
         VALUES (?, ?, ?, 0, 'subadmin', 0, ?, ?)`
      ).run(ownerEmail, ownerName, bcrypt.hashSync(initialPassword, 10), now, tenantId);
      ownerUserId = Number(ownerResult.lastInsertRowid);
      await db.prepare('UPDATE tenants SET owner_user_id = ? WHERE id = ?').run(ownerUserId, tenantId);
      if (!firebase.isConfigured()) {
        await db.prepare(
          'INSERT INTO invite_tokens (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)'
        ).run(ownerUserId, inviteHash, now + INVITE_TTL_MS, now);
      }
      await recordAudit(req, {
        tenantId,
        action: 'tenant.create',
        targetType: 'tenant',
        targetId: tenantId,
        metadata: { slug, ownerUserId },
      });
    });
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE' || err.code === '23505') {
      return res.status(409).json({ error: 'Tenant slug or owner email already exists.' });
    }
    return next(err);
  }

  let invitation;
  if (firebase.isConfigured()) {
    try {
      invitation = await firebase.createUserInvite(ownerEmail, ownerName);
      await db.prepare('UPDATE users SET firebase_uid = ? WHERE id = ? AND tenant_id = ?')
        .run(invitation.uid, ownerUserId, tenantId);
    } catch (err) {
      if (invitation?.uid) {
        try {
          await firebase.deleteUser(invitation.uid);
        } catch (cleanupError) {
          console.error('[firebase invite cleanup]', cleanupError.message);
        }
      }
      try {
        await db.transaction(async () => {
        await db.prepare('DELETE FROM audit_logs WHERE tenant_id = ? AND action = ? AND target_id = ?')
          .run(tenantId, 'tenant.create', String(tenantId));
        await db.prepare('DELETE FROM users WHERE id = ? AND tenant_id = ?').run(ownerUserId, tenantId);
        await db.prepare('DELETE FROM tenants WHERE id = ?').run(tenantId);
        });
      } catch (cleanupError) {
        return next(cleanupError);
      }
      return res.status(502).json({ error: `Could not create Firebase owner invite: ${err.message}` });
    }
  }

  const tenant = await db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  res.status(201).json({
    tenant: publicTenant(tenant),
    ...(invitation
      ? { passwordResetLink: invitation.passwordResetLink }
      : { inviteToken, inviteExpiresAt: now + INVITE_TTL_MS, inviteEndpoint: '/api/auth/accept-invite' }),
  });
});

router.patch('/tenants/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid tenant id.' });
  const tenant = await db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
  if (!tenant) return res.status(404).json({ error: 'Tenant not found.' });

  const { name, status, custom_domain: customDomain } = req.body || {};
  if (name !== undefined && (typeof name !== 'string' || !name.trim())) return res.status(400).json({ error: 'Tenant name cannot be empty.' });
  if (status !== undefined && !['active', 'disabled'].includes(status)) return res.status(400).json({ error: 'Status must be active or disabled.' });
  if (customDomain !== undefined && customDomain !== null
    && (typeof customDomain !== 'string' || !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(customDomain.trim()))) {
    return res.status(400).json({ error: 'custom_domain must be a valid hostname or null.' });
  }

  let branding;
  try {
    branding = parseBranding(req.body?.branding_json);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const updated = {
    name: name === undefined ? tenant.name : name.trim(),
    status: status === undefined ? tenant.status : status,
    customDomain: customDomain === undefined ? tenant.custom_domain : customDomain === null ? null : customDomain.trim().toLowerCase(),
    branding: branding === undefined ? tenant.branding_json : branding,
  };
  try {
    await db.transaction(async () => {
    await db.prepare(
      `UPDATE tenants SET name = ?, status = ?, custom_domain = ?, branding_json = ?, updated_at = ?
       WHERE id = ?`
    ).run(updated.name, updated.status, updated.customDomain, updated.branding, Date.now(), id);
    await recordAudit(req, {
      tenantId: id,
      action: 'tenant.update',
      targetType: 'tenant',
      targetId: id,
      metadata: { changes: updated },
    });
    });
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE' || err.code === '23505') return res.status(409).json({ error: 'That custom domain is already assigned.' });
    throw err;
  }
  res.json({ tenant: publicTenant(await db.prepare('SELECT * FROM tenants WHERE id = ?').get(id)) });
});

router.delete('/tenants/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid tenant id.' });
  const tenant = await db.prepare('SELECT id, slug, status FROM tenants WHERE id = ?').get(id);
  if (!tenant) return res.status(404).json({ error: 'Tenant not found.' });
  if (tenant.slug === PLATFORM_TENANT_SLUG) return res.status(409).json({ error: 'The default tenant cannot be disabled.' });
  await db.transaction(async () => {
    await db.prepare("UPDATE tenants SET status = 'disabled', updated_at = ? WHERE id = ?").run(Date.now(), id);
    await recordAudit(req, { tenantId: id, action: 'tenant.disable', targetType: 'tenant', targetId: id });
  });
  res.json({ ok: true, status: 'disabled' });
});

router.get('/tenants/:id/transactions', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid tenant id.' });
  if (!await db.prepare('SELECT id FROM tenants WHERE id = ?').get(id)) return res.status(404).json({ error: 'Tenant not found.' });
  const page = positiveInteger(req.query.page, 1);
  const limit = Math.min(positiveInteger(req.query.limit, 50), MAX_PAGE_SIZE);
  const entries = await db.prepare(
    `SELECT * FROM ledger_entries WHERE tenant_id = ?
     ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
  ).all(id, limit, (page - 1) * limit);
  const total = (await db.prepare('SELECT COUNT(*) AS total FROM ledger_entries WHERE tenant_id = ?').get(id)).total;
  res.json({ entries, page, limit, total });
});

router.get('/tenants/:id/ai-usage', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid tenant id.' });
  const tenant = await db.prepare('SELECT id, ai_credits FROM tenants WHERE id = ?').get(id);
  if (!tenant) return res.status(404).json({ error: 'Tenant not found.' });
  const generations = await db.prepare(
    `SELECT COUNT(*) AS generations, MIN(created_at) AS first_generation_at, MAX(created_at) AS last_generation_at
     FROM ai_generations WHERE tenant_id = ?`
  ).get(id);
  const ledgerUsage = await db.prepare(
    `SELECT COALESCE(SUM(ABS(amount)), 0) AS credits_used
     FROM ledger_entries WHERE tenant_id = ? AND type = 'ai_credit_usage'`
  ).get(id);
  res.json({
    tenantId: id,
    generations: generations.generations,
    creditsUsed: Math.max(generations.generations, ledgerUsage.credits_used),
    allocatedCreditsRemaining: tenant.ai_credits,
    firstGenerationAt: generations.first_generation_at,
    lastGenerationAt: generations.last_generation_at,
  });
});

router.post('/tenants/:id/impersonate', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid tenant id.' });
  const tenant = await db.prepare("SELECT * FROM tenants WHERE id = ? AND status = 'active'").get(id);
  if (!tenant) return res.status(404).json({ error: 'Active tenant not found.' });
  const subadmin = await db.prepare(
    "SELECT id FROM users WHERE id = ? AND tenant_id = ? AND role = 'subadmin'"
  ).get(tenant.owner_user_id, id);
  if (!subadmin) return res.status(409).json({ error: 'Tenant has no subadmin owner to impersonate.' });

  const token = signImpersonationToken({ actorUserId: req.user.id, tenantId: id });
  const expiresAt = Date.now() + 15 * 60 * 1000;
  await recordAudit(req, {
    tenantId: id,
    action: 'tenant.impersonate',
    targetType: 'user',
    targetId: subadmin.id,
    metadata: { expiresAt },
  });
  res.json({ impersonationToken: token, tenantId: id, subadminUserId: subadmin.id, expiresAt });
});

router.post('/tenants/:id/credits', async (req, res) => {
  const id = Number(req.params.id);
  const credits = Number(req.body?.credits);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid tenant id.' });
  if (!Number.isSafeInteger(credits) || credits < 1) return res.status(400).json({ error: 'credits must be a positive integer.' });
  const result = await db.transaction(async () => {
    const initialTenant = await db.prepare("SELECT * FROM tenants WHERE id = ? AND status = 'active'").get(id);
    if (!initialTenant) return { notFound: true };
    const initialOwner = await db.prepare(
      "SELECT id FROM users WHERE id = ? AND tenant_id = ? AND role = 'subadmin'"
    ).get(initialTenant.owner_user_id, id);
    if (!initialOwner) return { noOwner: true };
    const platformTenant = await db.getTenantBySlug(PLATFORM_TENANT_SLUG);
    const poolRow = await db.prepare('SELECT value FROM settings WHERE key = ? AND tenant_id = ? FOR UPDATE')
      .get('platform_ai_credit_pool', platformTenant.id);
    const platformPool = Number(poolRow?.value || 0);
    if (!Number.isSafeInteger(platformPool) || platformPool < credits) {
      return { insufficient: Number.isSafeInteger(platformPool) ? platformPool : 0 };
    }
    const tenant = await db.prepare("SELECT * FROM tenants WHERE id = ? AND status = 'active' FOR UPDATE").get(id);
    if (!tenant) return { notFound: true };
    const owner = await db.prepare(
      "SELECT id FROM users WHERE id = ? AND tenant_id = ? AND role = 'subadmin'"
    ).get(tenant.owner_user_id, id);
    if (!owner) return { noOwner: true };
    const remaining = platformPool - credits;
    const balanceAfter = tenant.ai_credits + credits;
    if (!Number.isSafeInteger(balanceAfter)) return { invalidBalance: true };
    await db.prepare('UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND tenant_id = ?')
      .run(String(remaining), Date.now(), 'platform_ai_credit_pool', platformTenant.id);
    await db.prepare('UPDATE tenants SET ai_credits = ai_credits + ? WHERE id = ?').run(credits, id);
    await db.prepare(
      `INSERT INTO ledger_entries
        (tenant_id, user_id, type, amount, balance_after, currency_code, reference, metadata_json, created_at)
       VALUES (?, ?, 'credit_allocation', ?, ?, NULL, ?, ?, ?)`
    ).run(id, owner.id, credits, balanceAfter, `ALLOC-${crypto.randomUUID()}`, JSON.stringify({
      allocatedBy: req.user.id,
      platformPoolRemaining: remaining,
      unit: 'ai_credit',
    }), Date.now());
    await recordAudit(req, {
      tenantId: id,
      action: 'tenant.credits.allocate',
      targetType: 'user',
      targetId: owner.id,
      metadata: { credits, balanceAfter, platformPoolRemaining: remaining },
    });
    return { allocated: credits, balanceAfter, platformPoolRemaining: remaining };
  });
  if (result.insufficient !== undefined) {
    return res.status(409).json({ error: 'Insufficient credits in the platform pool.', available: result.insufficient });
  }
  if (result.notFound) return res.status(404).json({ error: 'Active tenant not found.' });
  if (result.noOwner) return res.status(409).json({ error: 'Tenant has no subadmin owner to receive credits.' });
  if (result.invalidBalance) return res.status(400).json({ error: 'Tenant credit balance exceeds the supported limit.' });
  res.json({ tenantId: id, ...result });
});

router.get('/audit-logs', async (req, res) => {
  const page = positiveInteger(req.query.page, 1);
  const limit = Math.min(positiveInteger(req.query.limit, 50), MAX_PAGE_SIZE);
  const tenantId = req.query.tenant_id === undefined ? null : Number(req.query.tenant_id);
  const actorUserId = req.query.actor_user_id === undefined ? null : Number(req.query.actor_user_id);
  if (tenantId !== null && (!Number.isSafeInteger(tenantId) || tenantId < 1)) {
    return res.status(400).json({ error: 'tenant_id must be a positive integer.' });
  }
  if (actorUserId !== null && (!Number.isSafeInteger(actorUserId) || actorUserId < 1)) {
    return res.status(400).json({ error: 'actor_user_id must be a positive integer.' });
  }
  const filters = [];
  const params = [];
  if (tenantId !== null) {
    filters.push('tenant_id = ?');
    params.push(tenantId);
  }
  if (actorUserId !== null) {
    filters.push('actor_user_id = ?');
    params.push(actorUserId);
  }
  const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  const logs = await db.prepare(
    `SELECT * FROM audit_logs ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
  ).all(...params, limit, (page - 1) * limit);
  const total = (await db.prepare(`SELECT COUNT(*) AS total FROM audit_logs ${where}`).get(...params)).total;
  res.json({ logs, page, limit, total });
});

module.exports = router;
