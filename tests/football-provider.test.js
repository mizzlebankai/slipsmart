const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, test } = require('node:test');

const testDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'slipsmart-football-provider-'));
const childEnv = {
  ...process.env,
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

test('live matches prefer API-Football and count one request per scope', () => {
  const result = runInFreshProcess(`
    process.env.APIFOOTBALL_KEY = 'test-api-key';
    process.env.FOOTBALL_DATA_KEY = 'test-football-data-key';
    const calls = [];
    global.fetch = async (url) => {
      calls.push(String(url));
      return {
        ok: true,
        json: async () => ({
          response: [{
            fixture: { id: 123, date: '2026-10-14T20:00:00Z', status: { short: '2H' } },
            league: { name: 'Test League' },
            teams: { home: { name: 'Home' }, away: { name: 'Away' } },
            goals: { home: 1, away: 0 },
          }],
        }),
      };
    };
    const db = require('./src/db');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    const { getLiveMatches } = require('./src/services/footballProvider');
    getLiveMatches({ tenantId }).then(async (result) => {
      const usage = require('./src/services/providerUsage');
      process.stdout.write(JSON.stringify({
        source: result.source,
        match: result.matches[0],
        calls,
        globalCount: (await usage.getUsage('api_football', 'global', null)).request_count,
        tenantCount: (await usage.getUsage('api_football', 'tenant', tenantId)).request_count,
      }));
    }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `, 'api-football.sqlite');

  const parsed = JSON.parse(result);
  assert.equal(parsed.source, 'api_football');
  assert.equal(parsed.match.home, 'Home');
  assert.equal(parsed.match.awayScore, 0);
  assert.equal(parsed.calls.length, 1);
  assert.match(parsed.calls[0], /v3\.football\.api-sports\.io\/fixtures\?live=all/);
  assert.equal(parsed.globalCount, 1);
  assert.equal(parsed.tenantCount, 1);
});

test('live data is cached per tenant for 60 seconds', () => {
  const result = runInFreshProcess(`
    process.env.APIFOOTBALL_KEY = 'test-api-key';
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      return { ok: true, json: async () => ({ response: [] }) };
    };
    const db = require('./src/db');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    const { getLiveMatches } = require('./src/services/footballProvider');
    Promise.all([
      getLiveMatches({ tenantId }),
      getLiveMatches({ tenantId }),
      getLiveMatches({ tenantId }),
    ]).then(() => process.stdout.write(String(calls))).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `, 'cache.sqlite');
  assert.equal(result, '2');
});

test('empty live data falls back to today fixtures', () => {
  const result = runInFreshProcess(`
    process.env.APIFOOTBALL_KEY = 'test-api-key';
    const calls = [];
    global.fetch = async (url) => {
      calls.push(String(url));
      const live = String(url).includes('live=all');
      return {
        ok: true,
        json: async () => ({
          response: live ? [] : [{
            fixture: { id: 456, date: '2026-10-14T20:00:00Z', status: { short: 'NS' } },
            league: { name: 'Today League' },
            teams: { home: { name: 'Home' }, away: { name: 'Away' } },
            goals: { home: null, away: null },
          }],
        }),
      };
    };
    const db = require('./src/db');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    const { getLiveMatches } = require('./src/services/footballProvider');
    getLiveMatches({ tenantId }).then(async (result) => {
      const usage = require('./src/services/providerUsage');
      process.stdout.write(JSON.stringify({
        fallback: result.fallback,
        source: result.source,
        match: result.matches[0],
        calls,
        globalCount: (await usage.getUsage('api_football', 'global', null)).request_count,
        tenantCount: (await usage.getUsage('api_football', 'tenant', tenantId)).request_count,
      }));
    }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `, 'today-fallback.sqlite');

  const parsed = JSON.parse(result);
  assert.equal(parsed.fallback, 'today');
  assert.equal(parsed.source, 'api_football');
  assert.equal(parsed.match.status, 'NS');
  assert.equal(parsed.calls.length, 2);
  assert.match(parsed.calls[1], /fixtures\?date=/);
  assert.equal(parsed.globalCount, 2);
  assert.equal(parsed.tenantCount, 2);
});

test('a quota response exhausts API-Football and falls back to Football-Data.org', () => {
  const result = runInFreshProcess(`
    process.env.APIFOOTBALL_KEY = 'test-api-key';
    process.env.FOOTBALL_DATA_KEY = 'test-football-data-key';
    const calls = [];
    global.fetch = async (url) => {
      calls.push(String(url));
      if (String(url).includes('api-sports.io')) return { ok: false, status: 429 };
      return {
        ok: true,
        json: async () => ({
          matches: [{
            id: 987,
            status: 'IN_PLAY',
            utcDate: '2026-10-14T20:00:00Z',
            competition: { name: 'Test League' },
            homeTeam: { name: 'Home' },
            awayTeam: { name: 'Away' },
            score: { fullTime: { home: 2, away: 1 } },
          }],
        }),
      };
    };
    const db = require('./src/db');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    const usage = require('./src/services/providerUsage');
    const { getLiveMatches } = require('./src/services/footballProvider');
    usage.setDailyLimit('api_football', 4).then(() => getLiveMatches({ tenantId })).then(async (result) => {
      process.stdout.write(JSON.stringify({
        source: result.source,
        match: result.matches[0],
        apiCount: (await usage.getUsage('api_football', 'global', null)).request_count,
        apiErrors: (await usage.getUsage('api_football', 'global', null)).error_count,
        footballDataCount: (await usage.getUsage('football_data', 'global', null)).request_count,
        calls,
      }));
    }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `, 'quota-fallback.sqlite');
  const parsed = JSON.parse(result);
  assert.equal(parsed.source, 'football_data');
  assert.equal(parsed.match.status, 'LIVE');
  assert.equal(parsed.apiCount, 4);
  assert.equal(parsed.apiErrors, 1);
  assert.equal(parsed.footballDataCount, 1);
  assert.equal(parsed.calls.length, 2);
  assert.match(parsed.calls[1], /api\.football-data\.org\/v4\/matches\?status=LIVE/);
});

test('an API-Football authentication error does not fall back', () => {
  const result = runInFreshProcess(`
    process.env.APIFOOTBALL_KEY = 'invalid-test-key';
    process.env.FOOTBALL_DATA_KEY = 'test-football-data-key';
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      return { ok: false, status: 401 };
    };
    const db = require('./src/db');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    const { getLiveMatches } = require('./src/services/footballProvider');
    getLiveMatches({ tenantId }).then(() => {
      process.exitCode = 1;
    }).catch((error) => {
      process.stdout.write(JSON.stringify({ status: error.status, calls }));
    });
  `, 'auth-error.sqlite');
  assert.deepEqual(JSON.parse(result), { status: 401, calls: 1 });
});
