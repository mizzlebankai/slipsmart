const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../session');
const paystack = require('../services/paystack');
const email = require('../services/email');

const router = express.Router();

const DEFAULT_AI_CREDIT_PRICE_GHS = Number(process.env.AI_CREDIT_PRICE_GHS || 15);

async function defaultTenantId() {
  return (await db.getTenantBySlug('default')).id;
}

async function getCreditPriceGhs(tenantId) {
  const targetTenantId = tenantId ?? await defaultTenantId();
  const row = await db.prepare('SELECT value FROM settings WHERE key = ? AND tenant_id = ?').get('ai_credit_price_ghs', targetTenantId);
  const raw = row ? row.value : process.env.AI_CREDIT_PRICE_GHS;
  const price = Number(raw ?? DEFAULT_AI_CREDIT_PRICE_GHS);
  return Number.isFinite(price) && price >= 0 ? price : DEFAULT_AI_CREDIT_PRICE_GHS;
}

async function getCreditPacks(tenantId) {
  const base = await getCreditPriceGhs(tenantId);
  return [
    { id: 'pack1', credits: 1, priceGhs: Number(base.toFixed(2)), label: '1 AI generation' },
    { id: 'pack5', credits: 5, priceGhs: Number((base * 5).toFixed(2)), label: '5 AI generations' },
    { id: 'pack10', credits: 10, priceGhs: Number((base * 10).toFixed(2)), label: '10 AI generations' },
  ];
}

function demoPaymentsEnabled() {
  return !paystack.isConfigured() && process.env.NODE_ENV !== 'production';
}

async function getPack(packId, tenantId) {
  return (await getCreditPacks(tenantId)).find((p) => p.id === packId);
}

async function setCreditPriceGhs(value, tenantId) {
  const nextValue = Number(value);
  if (!Number.isFinite(nextValue) || nextValue < 0) return null;
  const targetTenantId = tenantId ?? await defaultTenantId();
  await db.prepare(
    `INSERT INTO settings (key, value, updated_at, tenant_id) VALUES (?, ?, ?, ?)
     ON CONFLICT (key, tenant_id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run('ai_credit_price_ghs', String(nextValue), Date.now(), targetTenantId);
  return getCreditPriceGhs(targetTenantId);
}

async function fulfillPurchase(purchase, { platformFeeAmount = 0 } = {}) {
  if (!Number.isSafeInteger(platformFeeAmount) || platformFeeAmount < 0) {
    throw new Error('Paystack fee must be a non-negative amount in minor currency units.');
  }

  let fresh;
  let user;
  const completed = await db.transaction(async () => {
    const current = await db.prepare('SELECT * FROM purchases WHERE id = ? AND tenant_id = ? FOR UPDATE')
      .get(purchase.id, purchase.tenant_id);
    if (!current || current.status === 'completed') {
      return false;
    }

    const updated = await db.prepare(
      "UPDATE purchases SET status = 'completed', paid_at = ? WHERE id = ? AND tenant_id = ? AND status != 'completed'"
    ).run(Date.now(), current.id, current.tenant_id);
    if (!updated.changes) {
      return false;
    }

    user = await db.prepare('SELECT id, email, name, ai_credits FROM users WHERE id = ? AND tenant_id = ? FOR UPDATE')
      .get(current.user_id, current.tenant_id);
    if (!user) throw new Error(`Purchase ${current.reference} has no matching tenant user.`);

    async function insertLedgerEntry(reference, type, amount, balanceAfter, metadata) {
      const exists = await db.prepare('SELECT 1 FROM ledger_entries WHERE reference = ?').get(reference);
      if (exists) return false;
      await db.prepare(
        `INSERT INTO ledger_entries
          (tenant_id, user_id, type, amount, balance_after, currency_code, reference, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        current.tenant_id,
        current.user_id,
        type,
        amount,
        balanceAfter,
        type === 'sale' || type === 'platform_fee' ? current.currency : null,
        reference,
        JSON.stringify(metadata),
        Date.now()
      );
      return true;
    }

    const purchaseMetadata = { currency: current.currency, purchaseReference: current.reference };
    await insertLedgerEntry(
      current.reference,
      'sale',
      current.amount,
      current.amount,
      { ...purchaseMetadata, purchaseType: current.slip_id ? 'slip' : 'credits' }
    );

    if (platformFeeAmount > 0) {
      await insertLedgerEntry(
        `${current.reference}:platform-fee`,
        'platform_fee',
        -platformFeeAmount,
        current.amount - platformFeeAmount,
        { ...purchaseMetadata, source: 'paystack' }
      );
    }

    if (current.credits > 0) {
      const creditReference = `${current.reference}:ai-credit-purchase`;
      if (!await db.prepare('SELECT 1 FROM ledger_entries WHERE reference = ?').get(creditReference)) {
        const balanceAfter = user.ai_credits + current.credits;
        if (!Number.isSafeInteger(balanceAfter)) {
          throw new Error(`AI credit balance exceeds the supported limit for purchase ${current.reference}.`);
        }
        await db.prepare('UPDATE users SET ai_credits = ? WHERE id = ? AND tenant_id = ?')
          .run(balanceAfter, current.user_id, current.tenant_id);
        await insertLedgerEntry(
          creditReference,
          'ai_credit_purchase',
          current.credits,
          balanceAfter,
          { unit: 'ai_credit', ...purchaseMetadata }
        );
      }
    }

    fresh = await db.prepare('SELECT * FROM purchases WHERE id = ? AND tenant_id = ?')
      .get(current.id, current.tenant_id);
    return true;
  });
  if (!completed) return false;

  const slip = fresh.slip_id ? await db.prepare('SELECT title FROM slips WHERE id = ? AND tenant_id = ?').get(fresh.slip_id, purchase.tenant_id) : null;
  email.sendReceipt({ email: user.email, name: user.name, purchase: fresh, slip })
    .then((sent) => {
      if (sent) return db.prepare('UPDATE purchases SET receipt_sent_at = ? WHERE id = ? AND tenant_id = ?').run(Date.now(), fresh.id, purchase.tenant_id);
    })
    .catch((err) => console.error('[receipt]', err.message));
  return true;
}

router.post('/reference', requireAuth, async (req, res, next) => {
  try {
    const { type, slipId, packId } = req.body || {};
    let amountGhs = 0;
    let slip_id = null;
    let pack_id = null;
    let credits = 0;

    if (type === 'slip') {
      const slip = await db.prepare('SELECT * FROM slips WHERE id = ? AND tenant_id = ? AND is_active = 1').get(slipId, req.tenant.id);
      if (!slip) return res.status(404).json({ error: 'Slip not found.' });
      const owned = await db
        .prepare("SELECT id FROM purchases WHERE user_id = ? AND slip_id = ? AND tenant_id = ? AND status = 'completed'")
        .get(req.user.id, slip.id, req.tenant.id);
      if (owned) return res.status(409).json({ error: 'You already own this slip.' });
      amountGhs = slip.price_ghs;
      slip_id = slip.id;
    } else if (type === 'credits') {
      const pack = await getPack(packId, req.tenant.id);
      if (!pack) return res.status(400).json({ error: 'Unknown credit pack.' });
      amountGhs = pack.priceGhs;
      pack_id = pack.id;
      credits = pack.credits;
    } else {
      return res.status(400).json({ error: 'Type must be "slip" or "credits".' });
    }

    const reference = paystack.newReference(type === 'slip' ? 'SLIP' : 'CREDIT');
    await db.prepare(
      `INSERT INTO purchases (user_id, slip_id, pack_id, credits, reference, amount, currency, status, created_at, tenant_id)
       VALUES (?, ?, ?, ?, ?, ?, 'GHS', 'pending', ?, ?)`
    ).run(req.user.id, slip_id, pack_id, credits, reference, Math.round(amountGhs * 100), Date.now(), req.tenant.id);

    res.json({
      reference,
      amountPesewas: Math.round(amountGhs * 100),
      currency: 'GHS',
      paystackPublicKey: process.env.PAYSTACK_PUBLIC_KEY || '',
      paystackEnabled: paystack.isConfigured(),
      demoPayments: demoPaymentsEnabled(),
    });
  } catch (err) {
    next(err);
  }
});

router.get('/verify/:reference', requireAuth, async (req, res, next) => {
  try {
    const purchase = await db.prepare('SELECT * FROM purchases WHERE reference = ? AND tenant_id = ?').get(req.params.reference, req.tenant.id);
    if (!purchase || purchase.user_id !== req.user.id) {
      return res.status(404).json({ error: 'Payment not found.' });
    }
    if (purchase.status === 'completed') return res.json({ status: 'completed', purchase: publicPurchase(purchase) });
    if (!paystack.isConfigured()) return res.status(503).json({ error: 'Paystack is not configured.' });

    const tx = await paystack.verifyTransaction(purchase.reference);
    if (tx.status !== 'success') {
      await db.prepare("UPDATE purchases SET status = 'failed' WHERE id = ? AND tenant_id = ? AND status = 'pending'").run(purchase.id, req.tenant.id);
      const failed = await db.prepare('SELECT * FROM purchases WHERE id = ? AND tenant_id = ?').get(purchase.id, req.tenant.id);
      return res.json({ status: 'failed', purchase: publicPurchase(failed) });
    }
    if (tx.amount !== purchase.amount) return res.status(400).json({ error: 'Paid amount mismatch.' });

    await fulfillPurchase(purchase, { platformFeeAmount: tx.fees ?? 0 });
    const fresh = await db.prepare('SELECT * FROM purchases WHERE id = ? AND tenant_id = ?').get(purchase.id, req.tenant.id);
    res.json({ status: 'completed', purchase: publicPurchase(fresh) });
  } catch (err) {
    next(err);
  }
});

// NOTE: the webhook endpoint lives in server.js — it needs the raw request body,
// which express.json() would otherwise consume before it reaches this router.

// Local testing only: stand-in for Paystack when no keys are configured.
router.post('/demo-pay', requireAuth, async (req, res) => {
  if (!demoPaymentsEnabled()) return res.status(403).json({ error: 'Demo payments are disabled.' });
  const { reference } = req.body || {};
  const purchase = await db.prepare('SELECT * FROM purchases WHERE reference = ? AND tenant_id = ?').get(reference, req.tenant.id);
  if (!purchase || purchase.user_id !== req.user.id) return res.status(404).json({ error: 'Payment not found.' });
  await fulfillPurchase(purchase);
  const fresh = await db.prepare('SELECT * FROM purchases WHERE id = ? AND tenant_id = ?').get(purchase.id, req.tenant.id);
  res.json({ status: 'completed', purchase: publicPurchase(fresh) });
});

router.get('/packs', async (req, res) => {
  res.json({ packs: await getCreditPacks(req.tenant.id), currency: 'GHS' });
});

router.get('/admin/credit-price', requireAdmin, async (req, res) => {
  res.json({ creditPriceGhs: await getCreditPriceGhs(req.tenant.id) });
});

router.put('/admin/credit-price', requireAdmin, async (req, res) => {
  const nextValue = Number(req.body?.creditPriceGhs);
  if (!Number.isFinite(nextValue) || nextValue < 0) {
    return res.status(400).json({ error: 'Credit price must be a valid non-negative number.' });
  }
  const price = await setCreditPriceGhs(nextValue, req.tenant.id);
  res.json({ creditPriceGhs: price, packs: await getCreditPacks(req.tenant.id) });
});

router.get('/mine', requireAuth, async (req, res) => {
  const rows = await db.prepare('SELECT * FROM purchases WHERE user_id = ? AND tenant_id = ? ORDER BY created_at DESC LIMIT 100').all(req.user.id, req.tenant.id);
  res.json({ purchases: rows.map(publicPurchase) });
});

router.get('/admin/orders', requireAdmin, async (req, res) => {
  const rows = await db
    .prepare(
      `SELECT p.*, u.email AS user_email FROM purchases p JOIN users u ON u.id = p.user_id AND u.tenant_id = p.tenant_id
       WHERE p.tenant_id = ? ORDER BY p.created_at DESC LIMIT 200`
    )
    .all(req.tenant.id);
  res.json({
    orders: rows.map((p) => ({ ...publicPurchase(p), userEmail: p.user_email })),
  });
});

router.delete('/admin/orders', requireAdmin, async (req, res) => {
  const scope = req.body?.scope || 'all';
  if (!['all', 'pending', 'failed'].includes(scope)) {
    return res.status(400).json({ error: 'Scope must be all, pending, or failed.' });
  }
  const result = scope === 'all'
    ? await db.prepare('DELETE FROM purchases WHERE tenant_id = ?').run(req.tenant.id)
    : await db.prepare('DELETE FROM purchases WHERE status = ? AND tenant_id = ?').run(scope, req.tenant.id);
  res.json({ ok: true, deleted: result.changes, scope });
});

function publicPurchase(p) {
  return {
    id: p.id,
    reference: p.reference,
    slipId: p.slip_id,
    packId: p.pack_id,
    credits: p.credits,
    amount: p.amount,
    currency: p.currency,
    status: p.status,
    createdAt: p.created_at,
    paidAt: p.paid_at,
  };
}

router.CREDIT_PACKS = getCreditPacks;
router.getCreditPacks = getCreditPacks;
router.getCreditPriceGhs = getCreditPriceGhs;
router.setCreditPriceGhs = setCreditPriceGhs;
router.fulfillPurchase = fulfillPurchase;
module.exports = router;
