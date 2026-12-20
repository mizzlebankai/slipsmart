const crypto = require('crypto');
const express = require('express');
const db = require('../db');
const { requireAuth } = require('../session');
const { requireRole, scopeToTenant } = require('../middleware/tenant');

const router = express.Router();
const MAX_PAGE_SIZE = 100;

router.use(requireAuth, requireRole('subadmin', 'superadmin'));

function pageNumber(value, fallback) {
  if (value === undefined) return fallback;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

async function recordAudit(req, tenantId, action, targetType, targetId, metadata = {}) {
  await db.prepare(
    `INSERT INTO audit_logs
      (actor_user_id, tenant_id, action, target_type, target_id, metadata_json, ip, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    req.user.id,
    tenantId,
    action,
    targetType,
    String(targetId),
    JSON.stringify(metadata),
    req.ip || null,
    Date.now()
  );
}

function parseBranding(value) {
  if (typeof value === 'string') {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('branding_json must be a JSON object.');
    }
    return JSON.stringify(parsed);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('branding_json must be a JSON object.');
  }
  return JSON.stringify(value);
}

router.get('/dashboard', async (req, res) => {
  const tenantId = scopeToTenant(req);
  const now = new Date();
  const startOfToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const sales = await db.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS amount, COUNT(*) AS count
     FROM purchases WHERE tenant_id = ? AND status = 'completed' AND paid_at >= ?`
  ).get(tenantId, startOfToday);
  const activeSlips = (await db.prepare(
    'SELECT COUNT(*) AS count FROM slips WHERE tenant_id = ? AND is_active = 1'
  ).get(tenantId)).count;
  const userCount = (await db.prepare(
    'SELECT COUNT(*) AS count FROM users WHERE tenant_id = ?'
  ).get(tenantId)).count;
  const userCredits = (await db.prepare(
    'SELECT COALESCE(SUM(ai_credits), 0) AS credits FROM users WHERE tenant_id = ?'
  ).get(tenantId)).credits;
  const tenantCredits = (await db.prepare('SELECT ai_credits FROM tenants WHERE id = ?').get(tenantId)).ai_credits;

  res.json({
    salesToday: {
      amountMinorUnits: sales.amount,
      currency: 'GHS',
      ghs: sales.amount / 100,
      transactions: sales.count,
    },
    activeSlips,
    users: userCount,
    aiCreditsRemaining: userCredits + tenantCredits,
  });
});

router.get('/users', async (req, res) => {
  const tenantId = scopeToTenant(req);
  const page = pageNumber(req.query.page, 1);
  const requestedLimit = pageNumber(req.query.limit, 50);
  if (!page || !requestedLimit) {
    return res.status(400).json({ error: 'page and limit must be positive integers.' });
  }
  const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
  const searchPattern = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
  const searchClause = search ? "AND (email LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')" : '';
  const searchParams = search ? [searchPattern, searchPattern] : [];
  const limit = Math.min(requestedLimit, MAX_PAGE_SIZE);
  const users = await db.prepare(
    `SELECT id, email, name, ai_credits, is_banned, role, created_at
     FROM users WHERE tenant_id = ? ${searchClause}
     ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
  ).all(tenantId, ...searchParams, limit, (page - 1) * limit);
  const total = (await db.prepare(
    `SELECT COUNT(*) AS total FROM users WHERE tenant_id = ? ${searchClause}`
  ).get(tenantId, ...searchParams)).total;
  res.json({ users, page, limit, total, search });
});

router.patch('/users/:id', async (req, res) => {
  const tenantId = scopeToTenant(req);
  const userId = Number(req.params.id);
  if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ error: 'Invalid user id.' });

  const { banned, creditAdjustment } = req.body || {};
  if (banned !== undefined && typeof banned !== 'boolean') {
    return res.status(400).json({ error: 'banned must be a boolean.' });
  }
  if (creditAdjustment !== undefined
    && (!Number.isSafeInteger(creditAdjustment) || creditAdjustment === 0)) {
    return res.status(400).json({ error: 'creditAdjustment must be a non-zero integer.' });
  }
  if (banned === undefined && creditAdjustment === undefined) {
    return res.status(400).json({ error: 'Provide banned and/or creditAdjustment.' });
  }

  const result = await db.transaction(async () => {
    const user = await db.prepare(
      "SELECT id, email, name, ai_credits, is_banned, role FROM users WHERE id = ? AND tenant_id = ? AND role = 'user' FOR UPDATE"
    ).get(userId, tenantId);
    if (!user) return { notFound: true };
    let balanceAfter = user.ai_credits;
    if (creditAdjustment !== undefined) {
      balanceAfter += creditAdjustment;
      if (!Number.isSafeInteger(balanceAfter) || balanceAfter < 0) {
        return { invalidBalance: true };
      }
      await db.prepare('UPDATE users SET ai_credits = ? WHERE id = ? AND tenant_id = ?')
        .run(balanceAfter, userId, tenantId);
      await db.prepare(
        `INSERT INTO ledger_entries
          (tenant_id, user_id, type, amount, balance_after, currency_code, reference, metadata_json, created_at)
         VALUES (?, ?, 'credit_allocation', ?, ?, NULL, ?, ?, ?)`
      ).run(
        tenantId,
        userId,
        creditAdjustment,
        balanceAfter,
        `SUBADMIN-CREDIT-${crypto.randomUUID()}`,
        JSON.stringify({ unit: 'ai_credit', source: 'subadmin_user_adjustment', allocatedBy: req.user.id }),
        Date.now()
      );
    }
    if (banned !== undefined) {
      await db.prepare('UPDATE users SET is_banned = ? WHERE id = ? AND tenant_id = ?')
        .run(banned ? 1 : 0, userId, tenantId);
      if (banned) await db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    }
    await recordAudit(req, tenantId, 'user.update', 'user', userId, {
      ...(banned === undefined ? {} : { banned }),
      ...(creditAdjustment === undefined ? {} : { creditAdjustment, balanceAfter }),
    });
    return {
      user: {
        ...user,
        ai_credits: balanceAfter,
        is_banned: banned === undefined ? user.is_banned : Number(banned),
      },
    };
  });
  if (result.notFound) return res.status(404).json({ error: 'User not found.' });
  if (result.invalidBalance) {
    return res.status(400).json({ error: 'Credit adjustment cannot make the user balance negative.' });
  }
  res.json({ user: result.user });
});

router.get('/transactions', async (req, res) => {
  const tenantId = scopeToTenant(req);
  const page = pageNumber(req.query.page, 1);
  const requestedLimit = pageNumber(req.query.limit, 50);
  if (!page || !requestedLimit) {
    return res.status(400).json({ error: 'page and limit must be positive integers.' });
  }
  const limit = Math.min(requestedLimit, MAX_PAGE_SIZE);
  const entries = await db.prepare(
    `SELECT * FROM ledger_entries WHERE tenant_id = ?
     ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
  ).all(tenantId, limit, (page - 1) * limit);
  const total = (await db.prepare('SELECT COUNT(*) AS total FROM ledger_entries WHERE tenant_id = ?')
    .get(tenantId)).total;
  res.json({ entries, page, limit, total });
});

router.get('/sales', async (req, res) => {
  const tenantId = scopeToTenant(req);
  const page = pageNumber(req.query.page, 1);
  const requestedLimit = pageNumber(req.query.limit, 50);
  if (!page || !requestedLimit) {
    return res.status(400).json({ error: 'page and limit must be positive integers.' });
  }
  const limit = Math.min(requestedLimit, MAX_PAGE_SIZE);
  const sales = await db.prepare(
    `SELECT p.id, p.reference, p.amount, p.currency, p.paid_at, p.created_at,
       s.id AS slip_id, s.title AS slip_title, u.id AS user_id, u.name AS user_name, u.email AS user_email
     FROM purchases p
     JOIN slips s ON s.id = p.slip_id AND s.tenant_id = p.tenant_id
     JOIN users u ON u.id = p.user_id AND u.tenant_id = p.tenant_id
     WHERE p.tenant_id = ? AND p.status = 'completed'
     ORDER BY p.paid_at DESC, p.id DESC LIMIT ? OFFSET ?`
  ).all(tenantId, limit, (page - 1) * limit);
  const total = (await db.prepare(
    `SELECT COUNT(*) AS total FROM purchases
     WHERE tenant_id = ? AND status = 'completed' AND slip_id IS NOT NULL`
  ).get(tenantId)).total;
  res.json({ sales, page, limit, total });
});

router.get('/ai-usage', async (req, res) => {
  const tenantId = scopeToTenant(req);
  const page = pageNumber(req.query.page, 1);
  const requestedLimit = pageNumber(req.query.limit, 50);
  if (!page || !requestedLimit) {
    return res.status(400).json({ error: 'page and limit must be positive integers.' });
  }
  const limit = Math.min(requestedLimit, MAX_PAGE_SIZE);
  const tenant = await db.prepare('SELECT ai_credits FROM tenants WHERE id = ?').get(tenantId);
  const generations = await db.prepare(
    `SELECT COUNT(*) AS generations, MIN(created_at) AS first_generation_at, MAX(created_at) AS last_generation_at
     FROM ai_generations WHERE tenant_id = ?`
  ).get(tenantId);
  const ledgerUsage = await db.prepare(
    `SELECT COALESCE(SUM(ABS(amount)), 0) AS credits_used
     FROM ledger_entries WHERE tenant_id = ? AND type = 'ai_credit_usage'`
  ).get(tenantId);
  const userCredits = (await db.prepare(
    'SELECT COALESCE(SUM(ai_credits), 0) AS credits FROM users WHERE tenant_id = ?'
  ).get(tenantId)).credits;
  const entries = await db.prepare(
    `SELECT g.id, g.user_id, u.name AS user_name, u.email AS user_email, g.filename, g.created_at
     FROM ai_generations g JOIN users u ON u.id = g.user_id AND u.tenant_id = g.tenant_id
     WHERE g.tenant_id = ?
     ORDER BY g.created_at DESC, g.id DESC LIMIT ? OFFSET ?`
  ).all(tenantId, limit, (page - 1) * limit);
  res.json({
    tenantId,
    generations: generations.generations,
    creditsUsed: Math.max(generations.generations, ledgerUsage.credits_used),
    aiCreditsRemaining: userCredits + tenant.ai_credits,
    firstGenerationAt: generations.first_generation_at,
    lastGenerationAt: generations.last_generation_at,
    entries,
    page,
    limit,
  });
});

router.post('/credits/allocate', async (req, res) => {
  const tenantId = scopeToTenant(req);
  const userId = Number(req.body?.userId);
  const credits = Number(req.body?.credits);
  if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ error: 'A valid userId is required.' });
  if (!Number.isSafeInteger(credits) || credits < 1) {
    return res.status(400).json({ error: 'credits must be a positive integer.' });
  }

  const result = await db.transaction(async () => {
    const user = await db.prepare(
      "SELECT id, ai_credits FROM users WHERE id = ? AND tenant_id = ? AND role = 'user' FOR UPDATE"
    ).get(userId, tenantId);
    if (!user) return { notFound: true };
    const tenant = await db.prepare('SELECT ai_credits FROM tenants WHERE id = ? FOR UPDATE').get(tenantId);
    if (tenant.ai_credits < credits) {
      return { insufficient: tenant.ai_credits };
    }
    const balanceAfter = user.ai_credits + credits;
    if (!Number.isSafeInteger(balanceAfter)) {
      return { invalidBalance: true };
    }
    const tenantCreditsRemaining = tenant.ai_credits - credits;
    await db.prepare('UPDATE tenants SET ai_credits = ? WHERE id = ?')
      .run(tenantCreditsRemaining, tenantId);
    await db.prepare('UPDATE users SET ai_credits = ? WHERE id = ? AND tenant_id = ?')
      .run(balanceAfter, userId, tenantId);
    await db.prepare(
      `INSERT INTO ledger_entries
        (tenant_id, user_id, type, amount, balance_after, currency_code, reference, metadata_json, created_at)
       VALUES (?, ?, 'credit_allocation', ?, ?, NULL, ?, ?, ?)`
    ).run(
      tenantId,
      userId,
      credits,
      balanceAfter,
      `SUBADMIN-ALLOC-${crypto.randomUUID()}`,
      JSON.stringify({ unit: 'ai_credit', allocatedBy: req.user.id, tenantCreditsRemaining }),
      Date.now()
    );
    await recordAudit(req, tenantId, 'user.credits.allocate', 'user', userId, {
      credits,
      balanceAfter,
      tenantCreditsRemaining,
    });
    return { allocated: credits, balanceAfter, tenantCreditsRemaining };
  });
  if (result.notFound) return res.status(404).json({ error: 'User not found.' });
  if (result.insufficient !== undefined) {
    return res.status(409).json({ error: 'Insufficient tenant credits.', available: result.insufficient });
  }
  if (result.invalidBalance) return res.status(400).json({ error: 'Credit balance exceeds the supported limit.' });
  res.json({ userId, ...result });
});

router.get('/branding', async (req, res) => {
  const tenantId = scopeToTenant(req);
  const tenant = await db.prepare('SELECT branding_json FROM tenants WHERE id = ?').get(tenantId);
  let branding;
  try {
    branding = JSON.parse(tenant.branding_json || '{}');
  } catch (err) {
    return res.status(500).json({ error: `Tenant branding is invalid JSON: ${err.message}` });
  }
  res.json({ branding });
});

router.patch('/branding', async (req, res) => {
  const tenantId = scopeToTenant(req);
  let brandingJson;
  try {
    brandingJson = parseBranding(req.body?.branding_json ?? req.body?.branding);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  await db.transaction(async () => {
    await db.prepare('UPDATE tenants SET branding_json = ?, updated_at = ? WHERE id = ?')
      .run(brandingJson, Date.now(), tenantId);
    await recordAudit(req, tenantId, 'tenant.branding.update', 'tenant', tenantId);
  });
  res.json({ branding: JSON.parse(brandingJson) });
});

module.exports = router;
