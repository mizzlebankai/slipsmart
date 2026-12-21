const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'slipsmart-tenant-tests-'));
process.env.SLIPSMART_DB_PATH = path.join(testDirectory, 'test.sqlite');
process.env.SLIPSMART_UPLOADS_DIR = path.join(testDirectory, 'uploads');
process.env.NODE_ENV = 'test';
process.env.REDIS_URL = '';
process.env.FIREBASE_PROJECT_ID = '';
process.env.PAYSTACK_SECRET_KEY = '';
process.env.PAYSTACK_PUBLIC_KEY = '';
process.env.GROQ_API_KEY = '';
process.env.GEMINI_API_KEY = 'test-api-key';
process.env.OPENAI_API_KEY = '';
process.env.APP_DOMAIN = 'vercel.app';

const db = require('../src/db');
const gemini = require('../src/services/gemini');
const { resolveTenant } = require('../src/middleware/tenant');
const { app } = require('../server');

let server;
let origin;
let tenants;
let users;
let sessions;
let slips;

function insertUser({ email, role, tenantId, aiCredits = 0, isAdmin = false }) {
  const result = db.prepare(
    `INSERT INTO users (email, name, password_hash, ai_credits, is_admin, role, created_at, tenant_id)
     VALUES (?, ?, '', ?, ?, ?, ?, ?)`
  ).run(email, email.split('@')[0], aiCredits, isAdmin ? 1 : 0, role, Date.now(), tenantId);
  return Number(result.lastInsertRowid);
}

function insertSession(userId) {
  const sid = `test-${userId}-${Math.random().toString(36).slice(2)}`;
  const now = Date.now();
  db.prepare('INSERT INTO sessions (sid, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(sid, userId, now, now + 60_000);
  return sid;
}

function insertSlip(tenantId, title) {
  const result = db.prepare(
    `INSERT INTO slips
      (title, league, odds_summary, price_ghs, description, content, is_active, created_at, tenant_id)
     VALUES (?, '', '', 10, '', 'Selections', 1, ?, ?)`
  ).run(title, Date.now(), tenantId);
  return Number(result.lastInsertRowid);
}

async function request(urlPath, { session, ...options } = {}) {
  const headers = new Headers(options.headers || {});
  if (session) headers.set('Cookie', `sid=${session}`);
  const response = await fetch(new URL(urlPath, origin), { ...options, headers });
  const contentType = response.headers.get('content-type') || '';
  const body = contentType.includes('application/json') ? await response.json() : await response.text();
  return { response, body };
}

before(async () => {
  const defaultTenant = db.getTenantBySlug('default');
  const alpha = db.createTenant({ name: 'Tenant Alpha', slug: 'alpha-test' });
  const beta = db.createTenant({ name: 'Tenant Beta', slug: 'beta-test' });
  tenants = { defaultTenant, alpha, beta };

  const superadminId = insertUser({
    email: 'superadmin@test.invalid',
    role: 'superadmin',
    tenantId: defaultTenant.id,
    isAdmin: true,
  });
  const subadminAId = insertUser({
    email: 'subadmin-a@test.invalid',
    role: 'subadmin',
    tenantId: alpha.id,
    isAdmin: true,
  });
  const subadminBId = insertUser({
    email: 'subadmin-b@test.invalid',
    role: 'subadmin',
    tenantId: beta.id,
    isAdmin: true,
  });
  const userAId = insertUser({
    email: 'user-a@test.invalid',
    role: 'user',
    tenantId: alpha.id,
    aiCredits: 1,
  });
  const legacyAdminId = insertUser({
    email: 'legacy-admin@test.invalid',
    role: 'user',
    tenantId: alpha.id,
    isAdmin: true,
  });
  db.prepare('UPDATE tenants SET owner_user_id = ? WHERE id = ?').run(subadminAId, alpha.id);
  db.prepare('UPDATE tenants SET owner_user_id = ? WHERE id = ?').run(subadminBId, beta.id);

  users = { superadminId, subadminAId, subadminBId, userAId, legacyAdminId };
  sessions = {
    superadmin: insertSession(superadminId),
    subadminA: insertSession(subadminAId),
    legacyAdmin: insertSession(legacyAdminId),
    userA: insertSession(userAId),
  };
  slips = {
    alpha: insertSlip(alpha.id, 'Alpha slip'),
    beta: insertSlip(beta.id, 'Beta secret slip'),
  };

  gemini.generateOddsFromScreenshot = async () => ({
    matches: [],
    slipSuggestion: { picks: [], combinedOdds: 1, bankrollAdvice: 'Test only.' },
    disclaimer: 'Test fixture.',
  });

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  db.close();
  fs.rmSync(testDirectory, { recursive: true, force: true });
});

test('tenant A admins cannot read tenant B data through scoped admin or slip routes', async () => {
  const subadminResponse = await request('/api/subadmin/users?tenant=alpha-test', {
    session: sessions.subadminA,
  });
  assert.equal(subadminResponse.response.status, 200);
  assert.ok(subadminResponse.body.users.some((user) => user.email === 'subadmin-a@test.invalid'));
  assert.ok(subadminResponse.body.users.every((user) => user.email !== 'subadmin-b@test.invalid'));

  const crossTenantAdminResponse = await request('/api/subadmin/users?tenant=beta-test', {
    session: sessions.subadminA,
  });
  assert.equal(crossTenantAdminResponse.response.status, 401);

  const ownTenantSlips = await request('/api/slips?tenant=alpha-test', {
    session: sessions.subadminA,
  });
  assert.equal(ownTenantSlips.response.status, 200);
  assert.deepEqual(ownTenantSlips.body.slips.map((slip) => slip.title), ['Alpha slip']);

  const crossTenantSlip = await request(`/api/slips/${slips.beta}?tenant=alpha-test`, {
    session: sessions.subadminA,
  });
  assert.equal(crossTenantSlip.response.status, 404);
});

test('tenant path URLs serve tenant pages and scope API requests', async () => {
  const page = await request('/t/alpha-test/ai-odds.html');
  assert.equal(page.response.status, 200);
  assert.match(page.body, /Upload screenshot/);

  const { response, body } = await request('/t/alpha-test/api/slips');
  assert.equal(response.status, 200);
  assert.deepEqual(body.slips.map((slip) => slip.title), ['Alpha slip']);
});

test('tenant path URLs reject unknown tenants', async () => {
  const { response, body } = await request('/t/missing-tenant/api/slips');
  assert.equal(response.status, 404);
  assert.equal(body.error, 'Tenant not found');
});

test('Vercel deployment hosts use the default tenant', async () => {
  const req = {
    hostname: 'slipsmart-jdc.vercel.app',
    headers: {},
    query: {},
    path: '/api/auth/me',
  };
  let nextCalled = false;
  let responseStatus = null;
  let responseBody = null;
  const res = {
    status(status) {
      responseStatus = status;
      return this;
    },
    json(body) {
      responseBody = body;
      return this;
    },
  };

  await resolveTenant(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, true);
  assert.equal(responseStatus, null);
  assert.equal(responseBody, null);
  assert.equal(req.tenant.slug, 'default');
});

test('a tenant A user cannot buy a tenant B slip', async () => {
  const { response, body } = await request('/api/payments/reference?tenant=alpha-test', {
    session: sessions.userA,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'slip', slipId: slips.beta }),
  });
  assert.equal(response.status, 404);
  assert.equal(body.error, 'Slip not found.');
});

test('tenant subadmins can publish and manage only their own slips and sales', async () => {
  const { response: createResponse, body: createBody } = await request('/api/slips?tenant=alpha-test', {
    session: sessions.subadminA,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Alpha subadmin slip',
      league: 'Premier League',
      oddsSummary: '4.20',
      priceGhs: 15,
      description: 'Tenant A offer',
      content: 'Selections',
    }),
  });
  assert.equal(createResponse.status, 201);
  const createdSlipId = createBody.slip.id;

  const { response: referenceResponse, body: referenceBody } = await request('/api/payments/reference?tenant=alpha-test', {
    session: sessions.userA,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'slip', slipId: createdSlipId }),
  });
  assert.equal(referenceResponse.status, 200);
  const { response: paymentResponse, body: paymentBody } = await request('/api/payments/demo-pay?tenant=alpha-test', {
    session: sessions.userA,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reference: referenceBody.reference }),
  });
  assert.equal(paymentResponse.status, 200);
  assert.equal(paymentBody.status, 'completed');
  const saleEntry = db.prepare('SELECT tenant_id, currency_code FROM ledger_entries WHERE reference = ?')
    .get(referenceBody.reference);
  assert.equal(saleEntry.tenant_id, tenants.alpha.id);
  assert.equal(saleEntry.currency_code, 'GHS');

  const now = Date.now();
  db.prepare(
    `INSERT INTO purchases
      (user_id, slip_id, credits, reference, amount, currency, status, created_at, paid_at, tenant_id)
     VALUES (?, ?, 0, ?, 1000, 'GHS', 'completed', ?, ?, ?)`
  ).run(users.subadminBId, slips.beta, `TEST-BETA-SALE-${now}`, now, now, tenants.beta.id);

  const { response: salesResponse, body: salesBody } = await request('/api/subadmin/sales?tenant=alpha-test', {
    session: sessions.subadminA,
  });
  assert.equal(salesResponse.status, 200);
  assert.equal(salesBody.total, 1);
  assert.equal(salesBody.sales[0].slip_title, 'Alpha subadmin slip');
  assert.equal(salesBody.sales[0].user_email, 'user-a@test.invalid');

  const { response: updateResponse } = await request(`/api/slips/${createdSlipId}?tenant=alpha-test`, {
    session: sessions.subadminA,
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ isActive: false }),
  });
  assert.equal(updateResponse.status, 200);
  const { body: ownSlipList } = await request('/api/slips?tenant=alpha-test', {
    session: sessions.subadminA,
  });
  assert.ok(ownSlipList.slips.some((slip) => slip.id === createdSlipId && !slip.isActive));
  assert.ok(ownSlipList.slips.every((slip) => slip.title !== 'Beta secret slip'));
});

test('legacy tenant admins can access the tenant dashboard', async () => {
  const { response, body } = await request('/api/subadmin/dashboard?tenant=alpha-test', {
    session: sessions.legacyAdmin,
  });

  assert.equal(response.status, 200);
  assert.equal(body.activeSlips, 1);
  assert.equal(body.users, 3);
});

test('superadmin can read all tenants', async () => {
  const { response, body } = await request('/api/superadmin/tenants', {
    session: sessions.superadmin,
  });
  assert.equal(response.status, 200);
  const slugs = body.tenants.map((tenant) => tenant.slug);
  assert.ok(slugs.includes('alpha-test'));
  assert.ok(slugs.includes('beta-test'));
  assert.ok(slugs.includes('default'));
});

test('superadmin session remains authenticated on another tenant site', async () => {
  const { response, body } = await request('/api/auth/me?tenant=alpha-test', {
    session: sessions.superadmin,
  });
  assert.equal(response.status, 200);
  assert.equal(body.user.id, users.superadminId);
  assert.equal(body.user.role, 'superadmin');

  const prediction = await request('/api/ai/predict-fixture?tenant=alpha-test', {
    method: 'POST',
    session: sessions.superadmin,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fixtureId: 0 }),
  });
  assert.equal(prediction.response.status, 400);
  assert.equal(prediction.body.error, 'A valid fixture id is required.');
});

test('impersonation token issuance is recorded in audit_logs', async () => {
  const { response, body } = await request(`/api/superadmin/tenants/${tenants.beta.id}/impersonate`, {
    session: sessions.superadmin,
    method: 'POST',
  });
  assert.equal(response.status, 200);
  assert.equal(typeof body.impersonationToken, 'string');

  const audit = db.prepare(
    `SELECT actor_user_id, tenant_id, action, target_type, target_id
     FROM audit_logs WHERE action = 'tenant.impersonate' AND tenant_id = ?`
  ).get(tenants.beta.id);
  assert.deepEqual({ ...audit }, {
    actor_user_id: users.superadminId,
    tenant_id: tenants.beta.id,
    action: 'tenant.impersonate',
    target_type: 'user',
    target_id: String(users.subadminBId),
  });
});

test('successful AI generation deducts one credit and writes exactly one linked usage entry', async () => {
  const form = new FormData();
  form.append('screenshot', new Blob([Buffer.from('test image')], { type: 'image/png' }), 'test.png');

  const { response, body } = await request('/api/ai/generate?tenant=alpha-test', {
    session: sessions.userA,
    method: 'POST',
    body: form,
  });
  assert.equal(response.status, 200);
  assert.equal(body.creditsLeft, 0);

  const generation = db.prepare(
    'SELECT id, tenant_id FROM ai_generations WHERE user_id = ? AND tenant_id = ?'
  ).get(users.userAId, tenants.alpha.id);
  assert.ok(generation);
  const usageEntries = db.prepare(
    `SELECT tenant_id, user_id, type, amount, reference
     FROM ledger_entries WHERE reference = ?`
  ).all(String(generation.id));
  assert.deepEqual(usageEntries.map((entry) => ({ ...entry })), [{
    tenant_id: tenants.alpha.id,
    user_id: users.userAId,
    type: 'ai_credit_usage',
    amount: -1,
    reference: String(generation.id),
  }]);
  assert.equal(
    db.prepare('SELECT ai_credits FROM users WHERE id = ?').get(users.userAId).ai_credits,
    0
  );
});

test('AI generation rejects screenshots larger than 1 MB', async () => {
  const form = new FormData();
  form.append(
    'screenshot',
    new Blob([Buffer.alloc(1024 * 1024 + 1)], { type: 'image/png' }),
    'large.png'
  );

  const { response, body } = await request('/api/ai/generate?tenant=alpha-test', {
    session: sessions.userA,
    method: 'POST',
    body: form,
  });
  assert.equal(response.status, 400);
  assert.equal(body.error, 'File too large');
});
