const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'slipsmart-serverless-'));
const dotenvPath = path.join(testDirectory, '.env');
fs.writeFileSync(dotenvPath, '');
process.env.NODE_ENV = 'test';
process.env.SLIPSMART_DB_PATH = path.join(testDirectory, 'test.sqlite');
process.env.REDIS_URL = '';
process.env.SUPERADMIN_EMAIL = '';
process.env.DOTENV_CONFIG_PATH = dotenvPath;

const app = require('../server');
const db = require('../src/db');
const { connectRateLimitStore } = require('../src/middleware/rateLimit');

after(() => {
  db.close();
  fs.rmSync(testDirectory, { recursive: true, force: true });
});

test('Vercel startup requires a shared rate-limit store', async () => {
  const previousVercelValue = process.env.VERCEL;
  process.env.VERCEL = '1';
  try {
    await assert.rejects(
      connectRateLimitStore(),
      /REDIS_URL is required on Vercel/
    );
  } finally {
    if (previousVercelValue === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previousVercelValue;
  }
});

test('the exported Express app initializes before serving serverless requests', async () => {
  assert.equal(typeof app, 'function');
  assert.equal(app.app, app);

  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve) => server.once('listening', resolve));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
