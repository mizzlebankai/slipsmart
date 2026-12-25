const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, test } = require('node:test');

const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'slipsmart-rate-limit-'));

after(() => {
  fs.rmSync(testDirectory, { recursive: true, force: true });
});

test('the sixth AI route request within a minute receives HTTP 429', () => {
  const result = spawnSync(process.execPath, ['-e', `
    process.env.NODE_ENV = 'test';
    process.env.SLIPSMART_DB_PATH = ${JSON.stringify(path.join(testDirectory, 'rate-limit.sqlite'))};
    process.env.SLIPSMART_UPLOADS_DIR = ${JSON.stringify(path.join(testDirectory, 'uploads'))};
    process.env.GROQ_API_KEY = '';
    process.env.GEMINI_API_KEY = '';
    process.env.APISPORTS_KEY = '';
    process.env.APIFOOTBALL_KEY = '';
    process.env.FOOTBALL_DATA_API_KEY = '';
    process.env.FOOTBALL_DATA_KEY = '';
    process.env.PAYSTACK_SECRET_KEY = '';
    process.env.PAYSTACK_PUBLIC_KEY = '';
    const { app } = require('./server');
    const server = app.listen(0, '127.0.0.1', async () => {
      try {
        const origin = 'http://127.0.0.1:' + server.address().port;
        const responses = [];
        for (let index = 0; index < 6; index += 1) {
          const response = await fetch(origin + '/api/ai/generate', { method: 'POST' });
          responses.push({
            status: response.status,
            retryAfter: response.headers.get('retry-after'),
            body: await response.json(),
          });
        }
        process.stdout.write(JSON.stringify(responses));
      } catch (error) {
        console.error(error);
        process.exitCode = 1;
      } finally {
        server.closeAllConnections();
        server.close();
        require('./src/db').close();
      }
    });
  `], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    timeout: 30_000,
  });

  assert.equal(result.status, 0, result.stderr);
  const responses = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.deepEqual(responses.slice(0, 5).map(({ status }) => status), [401, 401, 401, 401, 401]);
  assert.equal(responses[5].status, 429);
  assert.match(responses[5].retryAfter, /^[1-9]\d*$/);
  assert.deepEqual(responses[5].body, {
    error: 'Too many requests',
    retryAfter: Number(responses[5].retryAfter),
  });
});
