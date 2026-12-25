const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const db = require('../db');
const { createSession, destroySession, requireAuth } = require('../session');
const firebase = require('../services/firebase');

const router = express.Router();
const localAuthOnly = process.env.DEMO_MODE !== 'false';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const adminEmails = () =>
  (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

async function getTenantUser(userId, tenantId) {
  return db.prepare(
    `SELECT u.id, u.email, u.name, u.ai_credits, u.is_admin, u.role, u.status,
      u.balance, u.kyc_status, u.tenant_id,
      t.slug AS tenant_slug, t.branding_json
     FROM users u JOIN tenants t ON t.id = u.tenant_id
     WHERE u.id = ? AND u.tenant_id = ?`
  ).get(userId, tenantId);
}

router.post('/register', async (req, res) => {
  if (firebase.isConfigured() && !localAuthOnly) {
    return res.status(410).json({ error: 'Use Firebase authentication to create an account.' });
  }
  const { email, name, password } = req.body || {};
  if (!email || !name || !password) {
    return res.status(400).json({ error: 'Name, email and password are all required.' });
  }
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });

  const existing = await db.prepare('SELECT id FROM users WHERE email = ?').get(email.toLowerCase());
  if (existing) return res.status(409).json({ error: 'An account with this email already exists.' });

  const hash = bcrypt.hashSync(String(password), 10);
  const isAdmin = adminEmails().includes(email.toLowerCase()) ? 1 : 0;
  const result = await db
    .prepare(
      `INSERT INTO users
        (email, name, password_hash, is_admin, status, balance, kyc_status, created_at, tenant_id)
       VALUES (?, ?, ?, ?, 'pending_payment', 0, 'unverified', ?, ?)`
    )
    .run(email.toLowerCase(), String(name).trim(), hash, isAdmin, Date.now(), req.tenant.id);

  await createSession(res, Number(result.lastInsertRowid));
  const user = await getTenantUser(Number(result.lastInsertRowid), req.tenant.id);
  res.status(201).json({ user });
});

router.post('/accept-invite', async (req, res) => {
  const { token, password } = req.body || {};
  if (typeof token !== 'string' || typeof password !== 'string' || password.length < 8) {
    return res.status(400).json({ error: 'A valid invite token and password of at least 8 characters are required.' });
  }
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const invite = await db.prepare(
    `SELECT i.id, i.user_id, u.tenant_id
     FROM invite_tokens i JOIN users u ON u.id = i.user_id
     WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at > ?`
  ).get(tokenHash, Date.now());
  if (!invite || invite.tenant_id !== req.tenant.id) {
    return res.status(400).json({ error: 'Invite token is invalid, expired, or for a different tenant.' });
  }

  const usedAt = Date.now();
  const passwordHash = bcrypt.hashSync(password, 10);
  const claimedInvite = await db.transaction(async () => {
    const claimed = await db.prepare(
      'UPDATE invite_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?'
    ).run(usedAt, invite.id, usedAt);
    if (!claimed.changes) return false;
    await db.prepare('UPDATE users SET password_hash = ? WHERE id = ? AND tenant_id = ?')
      .run(passwordHash, invite.user_id, req.tenant.id);
    return true;
  });
  if (!claimedInvite) return res.status(400).json({ error: 'Invite token is invalid, expired, or already used.' });
  res.json({ ok: true });
});

router.post('/login', async (req, res) => {
  if (firebase.isConfigured() && !localAuthOnly) {
    return res.status(410).json({ error: 'Use Firebase authentication to log in.' });
  }
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });

  const row = await db.prepare('SELECT * FROM users WHERE email = ? AND tenant_id = ?').get(String(email).toLowerCase(), req.tenant.id);
  if (!row || row.is_banned || !bcrypt.compareSync(String(password), row.password_hash)) {
    return res.status(401).json({ error: 'Incorrect email or password.' });
  }
  await createSession(res, row.id);
  const user = await getTenantUser(row.id, req.tenant.id);
  res.json({ user });
});

router.post('/logout', async (req, res) => {
  await destroySession(req, res);
  res.json({ ok: true });
});

router.get('/me', async (req, res) => {
  if (!req.user) return res.json({ user: null, branding_json: req.tenant.branding_json });
  if (req.user.role === 'superadmin') {
    return res.json({
      branding_json: req.tenant.branding_json,
      user: { ...req.user, branding_json: req.tenant.branding_json },
    });
  }
  const user = await getTenantUser(req.user.id, req.tenant.id);
  if (!user) return res.json({ user: null, branding_json: req.tenant.branding_json });
  res.json({
    branding_json: user.branding_json,
    user: {
      ...req.user,
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      tenant_id: user.tenant_id,
      tenant_slug: user.tenant_slug,
      branding_json: user.branding_json,
    },
  });
});

router.post('/sync', requireAuth, (req, res) => res.json({ user: req.user }));

router.put('/me', requireAuth, async (req, res) => {
  const { name, password } = req.body || {};
  if (name && String(name).trim()) {
    await db.prepare('UPDATE users SET name = ? WHERE id = ? AND tenant_id = ?').run(String(name).trim(), req.user.id, req.tenant.id);
  }
  if (password) {
    if (String(password).length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    await db.prepare('UPDATE users SET password_hash = ? WHERE id = ? AND tenant_id = ?').run(bcrypt.hashSync(String(password), 10), req.user.id, req.tenant.id);
  }
  const user = await getTenantUser(req.user.id, req.tenant.id);
  res.json({ user });
});

module.exports = router;
