const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, test } = require('node:test');

const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'slipsmart-provider-usage-'));
const databasePath = path.join(testDirectory, 'provider-usage.sqlite');
const childEnv = {
  ...process.env,
  SLIPSMART_DB_PATH: databasePath,
  NODE_NO_WARNINGS: '1',
};

after(() => {
  fs.rmSync(testDirectory, { recursive: true, force: true });
});

function runInFreshProcess(script) {
  const result = spawnSync(process.execPath, ['-e', script], {
    env: childEnv,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('provider request usage increments atomically and persists across process restarts', () => {
  const countAfterIncrements = runInFreshProcess(`
    const { getUsage, incrementUsage } = require('./src/services/providerUsage');
    (async () => {
      for (let i = 0; i < 10; i += 1) await incrementUsage('groq', 'global', null);
      process.stdout.write(String((await getUsage('groq', 'global', null)).request_count));
    })().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `);
  assert.equal(countAfterIncrements, '10');

  const countAfterRestart = runInFreshProcess(`
    const { getUsage } = require('./src/services/providerUsage');
    getUsage('groq', 'global', null).then((usage) => {
      process.stdout.write(String(usage.request_count));
    }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `);
  assert.equal(countAfterRestart, '10');
});
