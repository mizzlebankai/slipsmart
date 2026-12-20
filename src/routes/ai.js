const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const multer = require('multer');
const db = require('../db');
const { requireAuth } = require('../session');
const ai = require('../services/ai');
const { getFixtureDetail } = require('../services/apisports');

const router = express.Router();

function isCreditExempt(user) {
  return Boolean(user.is_admin || user.role === 'superadmin');
}

async function getAiUser(user, tenantId) {
  const query = isCreditExempt(user)
    ? 'SELECT ai_credits FROM users WHERE id = ?'
    : 'SELECT ai_credits FROM users WHERE id = ? AND tenant_id = ?';
  return isCreditExempt(user)
    ? db.prepare(query).get(user.id)
    : db.prepare(query).get(user.id, tenantId);
}

async function hasAvailableCredit(user, tenantId) {
  if (isCreditExempt(user)) return true;
  return (await getAiUser(user, tenantId))?.ai_credits > 0;
}

async function consumeCredit(user, tenantId) {
  if (isCreditExempt(user)) {
    return (await getAiUser(user, tenantId))?.ai_credits ?? 0;
  }

  return db.transaction(async () => {
    const freshUser = await db.prepare('SELECT ai_credits FROM users WHERE id = ? AND tenant_id = ? FOR UPDATE').get(user.id, tenantId);
    if (!freshUser) {
      const error = new Error('User not found in this tenant.');
      error.status = 404;
      throw error;
    }
    if (freshUser.ai_credits < 1) {
      const error = new Error('You need an AI credit to generate odds. Buy a pack to continue.');
      error.status = 402;
      throw error;
    }
    await db.prepare('UPDATE users SET ai_credits = ai_credits - 1 WHERE id = ? AND tenant_id = ?')
      .run(user.id, tenantId);
    const balanceAfter = freshUser.ai_credits - 1;
    await db.prepare(
      `INSERT INTO ledger_entries
        (tenant_id, user_id, type, amount, balance_after, currency_code, reference, metadata_json, created_at)
       VALUES (?, ?, 'ai_credit_usage', -1, ?, NULL, ?, ?, ?)`
    ).run(tenantId, user.id, balanceAfter, `AI-USE-${crypto.randomUUID()}`, JSON.stringify({ source: 'user_wallet' }), Date.now());
    const remaining = await db.prepare('SELECT ai_credits FROM users WHERE id = ? AND tenant_id = ?')
      .get(user.id, tenantId).ai_credits;
    return remaining;
  });
}

async function recordGeneration(user, tenantId, filename, result) {
  return db.transaction(async () => {
    const query = isCreditExempt(user)
      ? 'SELECT ai_credits FROM users WHERE id = ? FOR UPDATE'
      : 'SELECT ai_credits FROM users WHERE id = ? AND tenant_id = ? FOR UPDATE';
    const freshUser = isCreditExempt(user)
      ? await db.prepare(query).get(user.id)
      : await db.prepare(query).get(user.id, tenantId);
    if (!freshUser) {
      const error = new Error('User not found in this tenant.');
      error.status = 404;
      throw error;
    }
    if (!isCreditExempt(user) && freshUser.ai_credits < 1) {
      const error = new Error('You need an AI credit to generate odds. Buy a pack to continue.');
      error.status = 402;
      throw error;
    }

    const generation = await db.prepare(
      'INSERT INTO ai_generations (user_id, filename, result_json, created_at, tenant_id) VALUES (?, ?, ?, ?, ?)'
    ).run(user.id, filename, JSON.stringify(result), Date.now(), tenantId);
    let creditsRemaining = freshUser.ai_credits;
    if (!isCreditExempt(user)) {
      creditsRemaining -= 1;
      await db.prepare('UPDATE users SET ai_credits = ? WHERE id = ? AND tenant_id = ?')
        .run(creditsRemaining, user.id, tenantId);
      await db.prepare(
        `INSERT INTO ledger_entries
          (tenant_id, user_id, type, amount, balance_after, currency_code, reference, metadata_json, created_at)
         VALUES (?, ?, 'ai_credit_usage', -1, ?, NULL, ?, ?, ?)`
      ).run(
        tenantId,
        user.id,
        creditsRemaining,
        String(generation.lastInsertRowid),
        JSON.stringify({ generationId: Number(generation.lastInsertRowid), source: 'user_wallet' }),
        Date.now()
      );
    }

    return creditsRemaining;
  });
}

const uploadsDir = process.env.SLIPSMART_UPLOADS_DIR
  || (process.env.VERCEL || process.env.NETLIFY ? path.join(os.tmpdir(), 'slipsmart-uploads') : path.join(__dirname, '..', '..', 'uploads'));
try {
  fs.mkdirSync(uploadsDir, { recursive: true });
} catch {
  // Read-only filesystem (serverless); uploads will use the tmp dir at request time.
}

const upload = multer({
  storage: multer.diskStorage({
    destination: uploadsDir,
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname) || '.png').toLowerCase();
      cb(null, `${req.user.id}-${Date.now()}${ext}`);
    },
  }),
  limits: { fileSize: 1 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!/^image\/(png|jpe?g|webp|gif)$/.test(file.mimetype)) {
      return cb(new Error('Only PNG, JPG, WEBP or GIF screenshots are allowed.'));
    }
    cb(null, true);
  },
});

router.get('/status', async (req, res) => {
  const tenantCredits = req.tenant
    ? (await db.prepare('SELECT ai_credits FROM tenants WHERE id = ?').get(req.tenant.id))?.ai_credits || 0
    : 0;
  res.json({
    configured: ai.isConfigured(),
    credits: req.user ? req.user.ai_credits + tenantCredits : 0,
    loggedIn: Boolean(req.user),
  });
});

router.post('/generate', requireAuth, (req, res) => {
  upload.single('screenshot')(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: 'Please upload a screenshot image.' });

    try {
      if (!ai.isConfigured()) {
        return res.status(503).json({
          error: 'AI odds generator is not configured yet. Add GROQ_API_KEY or GEMINI_API_KEY to the .env file, then restart the server.',
        });
      }

      const fresh = await getAiUser(req.user, req.tenant.id);
      if (!fresh) {
        return res.status(404).json({ error: 'User not found in this tenant.' });
      }
      if (!(await hasAvailableCredit(req.user, req.tenant.id))) {
        return res.status(402).json({ error: 'You need an AI credit to generate odds. Buy a pack to continue.' });
      }

      const generated = await ai.generateOddsFromScreenshot(req.file.path, req.file.mimetype, {
        tenantId: req.tenant.id,
        userId: req.user.id,
      });
      const result = generated.result;

      const credits = await recordGeneration(req.user, req.tenant.id, req.file.filename, result);
      res.json({ result, creditsLeft: credits });
    } catch (err) {
      if (process.env.NODE_ENV !== 'production') console.error('[ai generation]', err);
      const status = err.status || (err.error === 'All AI providers unavailable' ? 503 : 502);
      const message = status === 429
        ? 'AI is temporarily busy. Please try again later.'
        : status === 402
          ? err.message
          : 'AI analysis is temporarily unavailable. Please try again later.';
      res.status(status).json({ error: message });
    } finally {
      try {
        await fs.promises.unlink(req.file.path);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') console.error('[ai upload cleanup]', cleanupError);
      }
    }
  });
});

router.post('/predict-fixture', requireAuth, async (req, res) => {
  const fixtureId = Number(req.body?.fixtureId);
  if (!Number.isInteger(fixtureId) || fixtureId < 1) {
    return res.status(400).json({ error: 'A valid fixture id is required.' });
  }
  try {
    if (!ai.isConfigured()) {
      return res.status(503).json({ error: 'AI odds generator is not configured yet. Add GROQ_API_KEY or GEMINI_API_KEY to the .env file, then restart the server.' });
    }

    const fresh = await getAiUser(req.user, req.tenant.id);
    if (!fresh) return res.status(404).json({ error: 'User not found in this tenant.' });
    if (!(await hasAvailableCredit(req.user, req.tenant.id))) {
      return res.status(402).json({ error: 'You need an AI credit for a prediction. Buy a pack to continue.' });
    }

    let fixture;
    try {
      fixture = await getFixtureDetail(fixtureId);
    } catch (err) {
      return res.status(err.status || 502).json({ error: `Could not load this fixture: ${err.message}` });
    }

    const generated = await ai.predictFixture(fixture, {
      tenantId: req.tenant.id,
      userId: req.user.id,
    });
    const result = generated.result;

    const credits = await consumeCredit(req.user, req.tenant.id);
    res.json({ result, creditsLeft: credits });
  } catch (err) {
    if (process.env.NODE_ENV !== 'production') console.error('[ai prediction]', err);
    const status = err.status || (err.error === 'All AI providers unavailable' ? 503 : 502);
    const message = status === 429
      ? 'AI predictions are temporarily busy. Please try again later.'
      : status === 402
        ? err.message
        : 'AI prediction is temporarily unavailable. Please try again later.';
    res.status(status).json({ error: message });
  }
});

router.get('/history', requireAuth, async (req, res) => {
  const rows = await db
    .prepare('SELECT id, filename, result_json, created_at FROM ai_generations WHERE user_id = ? AND tenant_id = ? ORDER BY created_at DESC LIMIT 20')
    .all(req.user.id, req.tenant.id);
  res.json({
    generations: rows.map((r) => ({ id: r.id, filename: r.filename, createdAt: r.created_at, result: JSON.parse(r.result_json) })),
  });
});

module.exports = router;
