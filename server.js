require('dotenv').config();
require('express-async-errors');
const path = require('path');
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

const db = require('./src/db');
const { attachSession } = require('./src/session');
const { APP_DOMAIN, rewriteTenantPath, resolveTenant } = require('./src/middleware/tenant');
const {
  closeRateLimitStore,
  connectRateLimitStore,
  globalIpLimit,
  globalProviderLimit,
  perTenantLimit,
  perUserLimit,
} = require('./src/middleware/rateLimit');
const authRoutes = require('./src/routes/auth');
const matchesRoutes = require('./src/routes/matches');
const slipsRoutes = require('./src/routes/slips');
const paymentsRoutes = require('./src/routes/payments');
const sportsbookRoutes = require('./src/routes/sportsbook');
const aiRoutes = require('./src/routes/ai');
const superadminRoutes = require('./src/routes/superadmin');
const subadminRoutes = require('./src/routes/subadmin');
const aiProvider = require('./src/services/aiProvider');
const paystack = require('./src/services/paystack');
const firebase = require('./src/services/firebase');
const email = require('./src/services/email');

const { fulfillPurchase, getCreditPacks } = paymentsRoutes;
const app = express();
const PORT = process.env.PORT || 3000;
const SUPERADMIN_INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const demoMode = process.env.DEMO_MODE !== 'false';

function positiveIntegerEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return value;
}

const aiRequestsPerMinute = positiveIntegerEnv('AI_RATE_LIMIT_PER_MINUTE', 5);
const aiRequestsPerTenantPerHour = positiveIntegerEnv('AI_RATE_LIMIT_PER_HOUR_PER_TENANT', 100);

app.set('trust proxy', 1);

app.use((req, res, next) => {
  initializeRuntime().then(() => next(), next);
});

// Resolve tenant context before handling API endpoints (including the webhook).
app.use(rewriteTenantPath);
app.use('/api', globalIpLimit({ windowMs: 60_000, max: 300 }));
app.use(resolveTenant);

app.use(attachSession);
app.use(
  '/api/ai',
  perUserLimit({ windowMs: 60_000, max: aiRequestsPerMinute }),
  perTenantLimit({ windowMs: 3_600_000, max: aiRequestsPerTenantPerHour }),
  globalProviderLimit(['groq', 'gemini'])
);
app.use(
  '/api/matches',
  perTenantLimit({ windowMs: 60_000, max: 120 }),
  globalProviderLimit(['api_football', 'football_data'])
);
app.use('/api/payments', perUserLimit({ windowMs: 60_000, max: 10 }));
app.use('/api/auth', perUserLimit({ windowMs: 60_000, max: 20 }));

// Paystack webhook: raw body + signature check, mounted before express.json().
app.post('/api/payments/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const signature = req.headers['x-paystack-signature'];
  const raw = req.body instanceof Buffer ? req.body.toString('utf8') : '';
  if (!paystack.verifyWebhookSignature(raw, signature)) return res.status(401).json({ error: 'Bad signature' });

  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  if (event.event === 'charge.success') {
    const reference = event.data && event.data.reference;
    const purchase = reference && await db.prepare('SELECT * FROM purchases WHERE reference = ? AND tenant_id = ?').get(reference, req.tenant.id);
    if (purchase && purchase.status !== 'completed' && event.data.amount === purchase.amount) {
      await fulfillPurchase(purchase, { platformFeeAmount: event.data.fees ?? 0 });
    }
  }
  res.json({ ok: true });
});

app.post('/api/webhooks/paystack', express.raw({ type: 'application/json' }), async (req, res) => {
  const signature = req.headers['x-paystack-signature'];
  const raw = req.body instanceof Buffer ? req.body.toString('utf8') : '';
  if (!paystack.verifyWebhookSignature(raw, signature)) return res.status(401).json({ error: 'Bad signature' });
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  if (event.event === 'charge.success') {
    const reference = event.data?.reference;
    const payment = reference
      ? await db.prepare('SELECT purpose, amount, currency FROM payment_events WHERE reference = ?').get(reference)
      : null;
    if (payment) {
      await sportsbookRoutes.fulfillPayment(reference, {
        purpose: payment.purpose,
        amount: event.data.amount,
        currency: event.data.currency || payment.currency,
        transactionId: event.data.id,
      });
    }
  }
  res.json({ ok: true });
});

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

app.get('/health', (req, res) => res.json({ ok: true }));

app.get('/api/config', async (req, res) => {
  const defaultTenant = await db.getTenantBySlug('default');
  res.json({
    siteName: 'SlipSmart',
    environment: process.env.NODE_ENV || 'development',
    currency: 'GHS',
    paystackPublicKey: paystack.isConfigured() ? process.env.PAYSTACK_PUBLIC_KEY : '',
    paystackEnabled: paystack.isConfigured(),
    demoPayments: false,
    aiConfigured: !demoMode && aiProvider.isConfigured(),
    features: {
      ai: !demoMode && aiProvider.isConfigured(),
      liveMatches: !demoMode && Boolean(
        process.env.APIFOOTBALL_KEY
        || process.env.APISPORTS_KEY
        || process.env.FOOTBALL_DATA_KEY
        || process.env.FOOTBALL_DATA_API_KEY
      ),
    },
    providers: {
      ai: demoMode ? [] : ['groq', 'gemini'],
      football: demoMode ? [] : ['api_football', 'football_data'],
    },
    firebaseConfigured: !demoMode && firebase.isConfigured(),
    firebaseConfig: demoMode ? {} : firebase.clientConfig(),
    creditPacks: await getCreditPacks(defaultTenant.id),
  });
});

app.use('/api/auth', authRoutes);
app.use('/api', sportsbookRoutes);
app.use('/api/matches', matchesRoutes);
app.use('/api/slips', slipsRoutes);
app.use('/api/payments', paymentsRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/superadmin', superadminRoutes);
app.use('/api/subadmin', subadminRoutes);

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

app.use(express.static(path.join(__dirname, 'public')));
app.use('/assets', express.static(path.join(__dirname, 'assets')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'Something went wrong.' });
});

async function ensureSuperadmin() {
  const emailAddress = String(process.env.SUPERADMIN_EMAIL || '').trim().toLowerCase();
  if (!emailAddress) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddress)) {
    throw new Error('SUPERADMIN_EMAIL must be a valid email address.');
  }

  let user = await db.prepare('SELECT * FROM users WHERE lower(email) = ?').get(emailAddress);
  let firebaseUid = user?.firebase_uid || null;
  let invitation = null;
  let createdFirebaseUser = false;

  if (firebase.isConfigured()) {
    if (!firebaseUid) {
      const firebaseUser = await firebase.getUserByEmail(emailAddress);
      if (firebaseUser) {
        firebaseUid = firebaseUser.uid;
      } else {
        if (!email.isConfigured()) {
          throw new Error('Configure RESEND_API_KEY and RECEIPT_FROM to email the initial Firebase superadmin password link.');
        }
        invitation = await firebase.createUserInvite(emailAddress, user?.name || 'SlipSmart Superadmin');
        firebaseUid = invitation.uid;
        createdFirebaseUser = true;
      }
    }
  }

  const defaultTenant = await db.getTenantBySlug('default');
  const timestamp = Date.now();
  const existingInvite = user && !firebase.isConfigured()
    ? await db.prepare('SELECT id FROM invite_tokens WHERE user_id = ? AND used_at IS NULL AND expires_at > ?')
      .get(user.id, timestamp)
    : null;
  const needsLocalInvite = !firebase.isConfigured()
    && (!user || !user.password_hash)
    && !existingInvite;
  const inviteToken = needsLocalInvite ? crypto.randomBytes(32).toString('base64url') : null;
  const inviteHash = inviteToken
    ? crypto.createHash('sha256').update(inviteToken).digest('hex')
    : null;
  let userId;
  let createdDatabaseUser = false;

  try {
    await db.transaction(async () => {
      if (!user) {
        const result = await db.prepare(
          `INSERT INTO users
            (firebase_uid, email, name, password_hash, is_admin, role, created_at, tenant_id)
           VALUES (?, ?, ?, ?, 1, 'superadmin', ?, ?)`
        ).run(
          firebaseUid,
          emailAddress,
          'SlipSmart Superadmin',
          bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10),
          timestamp,
          defaultTenant.id
        );
        userId = Number(result.lastInsertRowid);
        createdDatabaseUser = true;
      } else {
        userId = user.id;
        await db.prepare("UPDATE users SET firebase_uid = COALESCE(firebase_uid, ?), is_admin = 1, role = 'superadmin' WHERE id = ?")
          .run(firebaseUid, userId);
      }

      if (inviteToken) {
        await db.prepare(
          'INSERT INTO invite_tokens (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)'
        ).run(userId, inviteHash, timestamp + SUPERADMIN_INVITE_TTL_MS, timestamp);
      }
    });
  } catch (err) {
    if (createdFirebaseUser) {
      try {
        await firebase.deleteUser(firebaseUid);
      } catch (cleanupError) {
        console.error('[superadmin bootstrap cleanup]', cleanupError.message);
      }
    }
    throw err;
  }

  if (invitation) {
    try {
      await email.sendAccountInvite({
        email: emailAddress,
        name: user?.name || 'SlipSmart Superadmin',
        passwordResetLink: invitation.passwordResetLink,
      });
    } catch (err) {
      if (createdDatabaseUser) {
        await db.prepare('DELETE FROM users WHERE id = ? AND tenant_id = ?').run(userId, defaultTenant.id);
      } else {
        await db.prepare('UPDATE users SET firebase_uid = NULL WHERE id = ? AND firebase_uid = ?')
          .run(userId, firebaseUid);
      }
      try {
        await firebase.deleteUser(firebaseUid);
      } catch (cleanupError) {
        console.error('[superadmin bootstrap cleanup]', cleanupError.message);
      }
      throw new Error(`Could not send the initial superadmin invite: ${err.message}`);
    }
    console.info(`[superadmin bootstrap] Firebase invite sent to ${emailAddress}.`);
  } else if (inviteToken) {
    const expiresAt = timestamp + SUPERADMIN_INVITE_TTL_MS;
    console.info(
      `[superadmin bootstrap] One-time invite for ${emailAddress}: POST /api/auth/accept-invite?tenant=default with {"token":"${inviteToken}","password":"<choose a password>"}. Expires ${new Date(expiresAt).toISOString()}.`
    );
  } else {
    console.info(`[superadmin bootstrap] Superadmin account ready for ${emailAddress}.`);
  }
  return db.prepare('SELECT id, email, role, tenant_id FROM users WHERE id = ?').get(userId);
}

function logStartup() {
  console.log(`SlipSmart running → http://localhost:${PORT}`);
  if (!paystack.isConfigured()) console.log('Paystack test-mode keys not set — payment initialization is disabled.');
  if (!email.isConfigured()) console.log('Receipt email not configured — add RESEND_API_KEY and a verified RECEIPT_FROM address.');
  if (!aiProvider.isConfigured()) console.log('GROQ_API_KEY and GEMINI_API_KEY are not set — AI odds generation is disabled.');
  if (!process.env.APISPORTS_KEY) console.log('APISPORTS_KEY not set — matches page shows demo fixtures.');
}

let runtimeInitialization;
let matchSimulationTimer;

function initializeRuntime() {
  if (!runtimeInitialization) {
    runtimeInitialization = (async () => {
      await db.initialize();
      await sportsbookRoutes.cleanupExpiredKyc();
      await connectRateLimitStore();
      await ensureSuperadmin();
    })().catch((error) => {
      runtimeInitialization = null;
      throw error;
    });
  }
  return runtimeInitialization;
}

async function startServer() {
  await initializeRuntime();
  if (!matchSimulationTimer) {
    matchSimulationTimer = setInterval(() => {
      sportsbookRoutes.syncMatchSimulation().catch((error) => {
        console.error('[match simulation]', error.message);
      });
    }, 1000);
    matchSimulationTimer.unref();
  }
  return new Promise((resolve, reject) => {
    const server = app.listen(PORT);
    server.once('listening', () => {
      logStartup();
      resolve(server);
    });
    server.once('error', reject);
  });
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('[startup]', err);
    process.exitCode = 1;
  });
}

module.exports = Object.assign(app, {
  app,
  APP_DOMAIN,
  ensureSuperadmin,
  initializeRuntime,
  startServer,
  closeRateLimitStore,
});
