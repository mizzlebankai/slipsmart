const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, test } = require('node:test');

const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'slipsmart-ai-provider-'));
const databasePath = path.join(testDirectory, 'ai-provider.sqlite');
const childEnv = {
  ...process.env,
  SLIPSMART_DB_PATH: databasePath,
  NODE_NO_WARNINGS: '1',
};

after(() => {
  fs.rmSync(testDirectory, { recursive: true, force: true });
});

function runInFreshProcess(script, databaseName) {
  const result = spawnSync(process.execPath, ['-e', script], {
    env: { ...childEnv, SLIPSMART_DB_PATH: path.join(testDirectory, databaseName) },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('a provider_config quota skips Groq and delegates to Gemini', () => {
  const result = runInFreshProcess(`
    process.env.GROQ_API_KEY = 'test-key';
    process.env.GEMINI_API_KEY = 'test-key';
    const gemini = require('./src/services/gemini');
    gemini.generatePrompt = async () => ({ providerResult: 'gemini' });
    const db = require('./src/db');
    const { setDailyLimit, getUsage } = require('./src/services/providerUsage');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    const { generateOdds } = require('./src/services/aiProvider');
    setDailyLimit('groq', 0).then(() => generateOdds({ prompt: 'Test prompt', tenantId })).then(async ({ provider, result }) => {
      process.stdout.write(JSON.stringify({
        provider,
        result,
        groqCount: (await getUsage('groq', 'global', null)).request_count,
        geminiCount: (await getUsage('gemini', 'global', null)).request_count,
      }));
    }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `, 'configured-quota.sqlite');
  assert.deepEqual(JSON.parse(result), {
    provider: 'gemini',
    result: { providerResult: 'gemini' },
    groqCount: 0,
    geminiCount: 1,
  });
});

test('a Groq HTTP 429 exhausts its quota and falls back to Gemini', () => {
  const result = runInFreshProcess(`
    process.env.GROQ_API_KEY = 'test-key';
    process.env.GEMINI_API_KEY = 'test-key';
    global.fetch = async () => ({ ok: false, status: 429 });
    const gemini = require('./src/services/gemini');
    gemini.generatePrompt = async () => ({ providerResult: 'gemini' });
    const db = require('./src/db');
    const { setDailyLimit, getUsage } = require('./src/services/providerUsage');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    const { generateOdds } = require('./src/services/aiProvider');
    setDailyLimit('groq', 5).then(() => generateOdds({ prompt: 'Test prompt', tenantId })).then(async ({ provider, result }) => {
      process.stdout.write(JSON.stringify({
        provider,
        result,
        groqCount: (await getUsage('groq', 'global', null)).request_count,
        groqErrors: (await getUsage('groq', 'global', null)).error_count,
      }));
    }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `, 'http-quota.sqlite');
  assert.deepEqual(JSON.parse(result), {
    provider: 'gemini',
    result: { providerResult: 'gemini' },
    groqCount: 5,
    groqErrors: 1,
  });
});

test('a Groq HTTP 400 falls back to Gemini for an unsupported model or request', () => {
  const result = runInFreshProcess(`
    process.env.GROQ_API_KEY = 'test-key';
    process.env.GEMINI_API_KEY = 'test-key';
    global.fetch = async () => ({ ok: false, status: 400 });
    const gemini = require('./src/services/gemini');
    gemini.generatePrompt = async () => ({ providerResult: 'gemini' });
    const db = require('./src/db');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    const { generateOdds } = require('./src/services/aiProvider');
    generateOdds({ prompt: 'Test prompt', tenantId }).then(({ provider, result }) => {
      process.stdout.write(JSON.stringify({ provider, result }));
    }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `, 'http-bad-request.sqlite');
  assert.deepEqual(JSON.parse(result), {
    provider: 'gemini',
    result: { providerResult: 'gemini' },
  });
});

test('a Groq authentication error is not treated as a quota fallback', () => {
  const result = runInFreshProcess(`
    process.env.GROQ_API_KEY = 'invalid-test-key';
    process.env.GEMINI_API_KEY = 'test-key';
    global.fetch = async () => ({ ok: false, status: 401 });
    const gemini = require('./src/services/gemini');
    let geminiCalls = 0;
    gemini.generatePrompt = async () => {
      geminiCalls += 1;
      return { providerResult: 'gemini' };
    };
    const db = require('./src/db');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    const { generateOdds } = require('./src/services/aiProvider');
    generateOdds({ prompt: 'Test prompt', tenantId }).then(() => {
      process.exitCode = 1;
    }).catch((error) => {
      process.stdout.write(JSON.stringify({ status: error.status, geminiCalls }));
    });
  `, 'authentication-error.sqlite');
  assert.deepEqual(JSON.parse(result), { status: 401, geminiCalls: 0 });
});
