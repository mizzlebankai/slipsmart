const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, test } = require('node:test');

const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'slipsmart-superadmin-provider-'));

after(() => {
  fs.rmSync(testDirectory, { recursive: true, force: true });
});

test('superadmin can view provider usage and change audited provider config', () => {
  const result = spawnSync(process.execPath, ['-e', `
    process.env.NODE_ENV = 'test';
    process.env.DEMO_MODE = 'false';
    process.env.REDIS_URL = '';
    process.env.SLIPSMART_DB_PATH = ${JSON.stringify(path.join(testDirectory, 'providers.sqlite'))};
    process.env.SLIPSMART_UPLOADS_DIR = ${JSON.stringify(path.join(testDirectory, 'uploads'))};
    process.env.GROQ_API_KEY = '';
    process.env.GEMINI_API_KEY = '';
    process.env.APIFOOTBALL_KEY = '';
    process.env.APISPORTS_KEY = '';
    process.env.FOOTBALL_DATA_KEY = '';
    process.env.FOOTBALL_DATA_API_KEY = '';
    process.env.FIREBASE_API_KEY = '';
    process.env.FIREBASE_PROJECT_ID = '';
    process.env.PAYSTACK_PUBLIC_KEY = '';
    const db = require('./src/db');
    const tenant = db.getTenantBySlug('default');
    const userId = Number(db.prepare(
      "INSERT INTO users (email, name, password_hash, is_admin, role, created_at, tenant_id) VALUES ('provider-admin@test.invalid', 'Provider Admin', '', 1, 'superadmin', ?, ?)"
    ).run(Date.now(), tenant.id).lastInsertRowid);
    const sid = 'provider-admin-session';
    const now = Date.now();
    db.prepare('INSERT INTO sessions (sid, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(sid, userId, now, now + 60_000);
    const usage = require('./src/services/providerUsage');
    const { app } = require('./server');
    const server = app.listen(0, '127.0.0.1', async () => {
      try {
        await usage.incrementUsage('groq', 'global', null);
        await usage.incrementUsage('groq', 'tenant', tenant.id);
        const base = 'http://127.0.0.1:' + server.address().port;
        const headers = { Cookie: 'sid=' + sid };
        const usageResponse = await fetch(base + '/api/superadmin/provider-usage', { headers });
        const usageBody = await usageResponse.json();
        const patchResponse = await fetch(base + '/api/superadmin/provider-config/groq', {
          method: 'PATCH',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ daily_limit: 8, enabled: false }),
        });
        const patchBody = await patchResponse.json();
        await usage.setDailyLimit('api_football', 0);
        const healthResponse = await fetch(base + '/api/superadmin/provider-health', { headers });
        const healthBody = await healthResponse.json();
        const configResponse = await fetch(base + '/api/config');
        const configBody = await configResponse.json();
        process.stdout.write(JSON.stringify({
          usageStatus: usageResponse.status,
          groqUsage: usageBody.providers.find((row) => row.provider === 'groq'),
          patchStatus: patchResponse.status,
          patchBody,
          health: healthBody,
          auditCount: db.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'provider.config.update'").get().count,
          config: configBody,
        }));
      } catch (error) {
        console.error(error);
        process.exitCode = 1;
      } finally {
        server.close();
      }
    });
  `], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    timeout: 30_000,
  });

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(output.usageStatus, 200);
  assert.equal(output.groqUsage.global.request_count, 1);
  assert.equal(output.groqUsage.tenants[0].request_count, 1);
  assert.equal(output.patchStatus, 200);
  assert.equal(output.patchBody.daily_limit, 8);
  assert.equal(output.patchBody.enabled, false);
  assert.equal(output.health.groq, 'disabled');
  assert.equal(output.health.api_football, 'exhausted');
  assert.equal(output.health.gemini, 'ok');
  assert.equal(output.auditCount, 1);
  assert.deepEqual(output.config.features, { ai: false, liveMatches: false });
  assert.deepEqual(output.config.providers, {
    ai: ['groq', 'gemini'],
    football: ['api_football', 'football_data'],
  });
  assert.equal(JSON.stringify(output.config).includes('GROQ_API_KEY'), false);
});
