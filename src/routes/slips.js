const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../session');

const router = express.Router();

async function ownsSlip(userId, slipId, tenantId) {
  return Boolean(
    await db
      .prepare("SELECT id FROM purchases WHERE user_id = ? AND slip_id = ? AND tenant_id = ? AND status = 'completed'")
      .get(userId, slipId, tenantId)
  );
}

function isTenantAdmin(user) {
  return Boolean(user && (user.is_admin || ['subadmin', 'superadmin'].includes(user.role)));
}

async function shape(s, user, tenantId) {
  const owned = user ? await ownsSlip(user.id, s.id, tenantId) || isTenantAdmin(user) : false;
  return {
    id: s.id,
    title: s.title,
    league: s.league,
    oddsSummary: s.odds_summary,
    priceGhs: s.price_ghs,
    description: s.description,
    owned,
    isActive: Boolean(s.is_active),
    createdAt: s.created_at,
  };
}

router.get('/', async (req, res) => {
  const admin = isTenantAdmin(req.user);
  const slips = admin
    ? await db.prepare('SELECT * FROM slips WHERE tenant_id = ? ORDER BY created_at DESC').all(req.tenant.id)
    : await db.prepare('SELECT * FROM slips WHERE tenant_id = ? AND is_active = 1 ORDER BY created_at DESC').all(req.tenant.id);
  res.json({ slips: await Promise.all(slips.map((s) => shape(s, req.user, req.tenant.id))) });
});

router.get('/:id', async (req, res) => {
  const s = await db.prepare('SELECT * FROM slips WHERE id = ? AND tenant_id = ? AND is_active = 1').get(req.params.id, req.tenant.id);
  if (!s) return res.status(404).json({ error: 'Slip not found.' });

  const owned = req.user ? await ownsSlip(req.user.id, s.id, req.tenant.id) || isTenantAdmin(req.user) : false;
  const out = await shape(s, req.user, req.tenant.id);
  if (owned) out.content = s.content;
  res.json({ slip: out });
});

router.post('/', requireAdmin, async (req, res) => {
  const { title, league, oddsSummary, priceGhs, description, content } = req.body || {};
  if (!title || !String(title).trim()) return res.status(400).json({ error: 'Slip title is required.' });
  const price = Number(priceGhs);
  if (!Number.isFinite(price) || price < 0) return res.status(400).json({ error: 'Price must be a valid number (GHS).' });

  const result = await db
    .prepare(
      `INSERT INTO slips (title, league, odds_summary, price_ghs, description, content, is_active, created_at, tenant_id)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
    )
    .run(
      String(title).trim(),
      String(league || '').trim(),
      String(oddsSummary || '').trim(),
      price,
      String(description || '').trim(),
      String(content || '').trim(),
      Date.now(),
      req.tenant.id
    );
  const slip = await db.prepare('SELECT * FROM slips WHERE id = ? AND tenant_id = ?').get(Number(result.lastInsertRowid), req.tenant.id);
  res.status(201).json({ slip: await shape(slip, req.user, req.tenant.id) });
});

router.put('/:id', requireAdmin, async (req, res) => {
  const s = await db.prepare('SELECT * FROM slips WHERE id = ? AND tenant_id = ?').get(req.params.id, req.tenant.id);
  if (!s) return res.status(404).json({ error: 'Slip not found.' });

  const { title, league, oddsSummary, priceGhs, description, content, isActive } = req.body || {};
  await db.prepare(
    `UPDATE slips SET title = ?, league = ?, odds_summary = ?, price_ghs = ?, description = ?, content = ?, is_active = ? WHERE id = ? AND tenant_id = ?`
  ).run(
    title !== undefined ? String(title).trim() : s.title,
    league !== undefined ? String(league).trim() : s.league,
    oddsSummary !== undefined ? String(oddsSummary).trim() : s.odds_summary,
    priceGhs !== undefined ? Number(priceGhs) : s.price_ghs,
    description !== undefined ? String(description).trim() : s.description,
    content !== undefined ? String(content).trim() : s.content,
    isActive !== undefined ? (isActive ? 1 : 0) : s.is_active,
    s.id,
    req.tenant.id
  );
  const slip = await db.prepare('SELECT * FROM slips WHERE id = ? AND tenant_id = ?').get(s.id, req.tenant.id);
  res.json({ slip: await shape(slip, req.user, req.tenant.id) });
});

router.delete('/:id', requireAdmin, async (req, res) => {
  const slip = await db.prepare('SELECT id FROM slips WHERE id = ? AND tenant_id = ?').get(req.params.id, req.tenant.id);
  if (!slip) return res.status(404).json({ error: 'Slip not found.' });
  await db.transaction(async () => {
    await db.prepare('UPDATE purchases SET slip_id = NULL WHERE slip_id = ? AND tenant_id = ?').run(slip.id, req.tenant.id);
    await db.prepare('DELETE FROM slips WHERE id = ? AND tenant_id = ?').run(slip.id, req.tenant.id);
  });
  res.json({ ok: true });
});

router.get('/purchased/mine', requireAuth, async (req, res) => {
  const rows = db
    .prepare(
      `SELECT s.* FROM purchases p JOIN slips s ON s.id = p.slip_id
       WHERE p.user_id = ? AND p.tenant_id = ? AND s.tenant_id = ? AND p.status = 'completed' ORDER BY p.paid_at DESC`
    )
    .all(req.user.id, req.tenant.id, req.tenant.id);
  const shaped = await Promise.all(rows.map(async (s) => ({
    ...await shape(s, req.user, req.tenant.id),
    content: s.content,
  })));
  res.json({ slips: shaped });
});

module.exports = router;
