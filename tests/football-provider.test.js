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

test('league catalogs use the latest season when the provider omits current flags', () => {
  const result = runInFreshProcess(`
    process.env.APIFOOTBALL_KEY = 'test-api-key';
    global.fetch = async () => ({
      ok: true,
      json: async () => ({
        response: [
          {
            league: { id: 39, name: 'Premier League' },
            country: { name: 'England' },
            seasons: [{ year: 2023 }, { year: 2025 }, { year: 2024 }],
          },
          {
            league: { id: 140, name: 'La Liga' },
            seasons: [{ year: 2025 }, { year: 2024, current: true }],
          },
        ],
      }),
    });
    const db = require('./src/db');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    require('./src/services/footballProvider').getLeagues({ tenantId }).then((result) => {
      process.stdout.write(JSON.stringify(result.leagues.map(({ name, country, season }) => ({ name, country, season }))));
    }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `, 'league-seasons.sqlite');

  assert.deepEqual(JSON.parse(result), [
    { name: 'Premier League', country: 'England', season: 2025 },
    { name: 'La Liga', country: '', season: 2024 },
  ]);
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

test('team and squad catalogs fall back to Football-Data when API-Football has no data', () => {
  const result = runInFreshProcess(`
    process.env.APIFOOTBALL_KEY = 'test-api-key';
    process.env.FOOTBALL_DATA_KEY = 'test-football-data-key';
    const calls = [];
    global.fetch = async (input) => {
      const url = new URL(String(input));
      calls.push(url.toString());
      if (url.origin === 'https://v3.football.api-sports.io') {
        return { ok: true, json: async () => ({ response: [] }) };
      }
      if (url.pathname === '/v4/competitions') {
        return {
          ok: true,
          json: async () => ({
            competitions: [{
              id: 2021,
              code: 'PL',
              name: 'Premier League',
              area: { name: 'England' },
              emblem: 'https://example.test/pl.png',
            }],
          }),
        };
      }
      if (url.pathname === '/v4/competitions/PL/teams') {
        return {
          ok: true,
          json: async () => ({
            teams: [{
              id: 64,
              name: 'Liverpool FC',
              shortName: 'Liverpool',
              tla: 'LIV',
              crest: 'https://example.test/liverpool.png',
              area: { name: 'England' },
            }],
          }),
        };
      }
      if (url.pathname === '/v4/teams/64') {
        return {
          ok: true,
          json: async () => ({
            squad: [{ id: 10, name: 'Live Squad Player', position: 'Attacker', shirtNumber: 9 }],
          }),
        };
      }
      throw new Error('Unexpected request: ' + url);
    };
    const db = require('./src/db');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    const provider = require('./src/services/footballProvider');
    provider.getTeams({
      tenantId,
      provider: 'api_football',
      providerId: '39',
      leagueName: 'Premier League',
      country: 'England',
      season: 2026,
    }).then(async (teams) => {
      const squad = await provider.getSquad({
        tenantId,
        provider: 'api_football',
        providerId: '42',
        teamName: 'Liverpool FC',
        leagueName: 'Premier League',
        country: 'England',
      });
      process.stdout.write(JSON.stringify({ teams, squad, calls }));
    }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `, 'catalog-fallback.sqlite');

  const parsed = JSON.parse(result);
  assert.equal(parsed.teams.source, 'football_data');
  assert.equal(parsed.teams.teams[0].providerId, '64');
  assert.equal(parsed.squad.source, 'football_data');
  assert.equal(parsed.squad.players[0].name, 'Live Squad Player');
  assert.ok(parsed.calls.some((url) => url.includes('/competitions/PL/teams')));
  assert.ok(parsed.calls.some((url) => url.endsWith('/teams/64')));
});

test('team catalogs fall back when API-Football rejects the requested season', () => {
  const result = runInFreshProcess(`
    process.env.APIFOOTBALL_KEY = 'test-api-key';
    process.env.FOOTBALL_DATA_KEY = 'test-football-data-key';
    const calls = [];
    global.fetch = async (input) => {
      const url = new URL(String(input));
      calls.push(url.toString());
      if (url.origin === 'https://v3.football.api-sports.io') {
        if (url.pathname === '/leagues') {
          return {
            ok: true,
            json: async () => ({
              response: [{
                league: { id: 39, name: 'Premier League' },
                country: { name: 'England' },
                seasons: [{ year: 2026, current: true }],
              }],
            }),
          };
        }
        return {
          ok: true,
          json: async () => ({
            errors: { plan: 'Free plan does not support this season.' },
            response: [],
          }),
        };
      }
      if (url.pathname === '/v4/competitions') {
        return {
          ok: true,
          json: async () => ({
            competitions: [
              { id: 999, code: 'NAM', name: 'Premier League', area: { name: 'Namibia' } },
              { id: 2021, code: 'PL', name: 'Premier League', area: { name: 'England' } },
            ],
          }),
        };
      }
      if (url.pathname === '/v4/competitions/PL/teams') {
        return {
          ok: true,
          json: async () => ({
            teams: [{
              id: 64,
              name: 'Liverpool FC',
              shortName: 'Liverpool',
              crest: 'https://example.test/liverpool.png',
              area: { name: 'England' },
            }],
          }),
        };
      }
      throw new Error('Unexpected request: ' + url);
    };
    const db = require('./src/db');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    const provider = require('./src/services/footballProvider');
    provider.getLeagues({ tenantId, force: true }).then(async (leagueData) => {
      const league = leagueData.leagues[0];
      const teams = await provider.getTeams({
        tenantId,
        provider: league.provider,
        providerId: league.providerId,
        leagueName: league.name,
        country: league.country,
        season: league.season,
      });
      process.stdout.write(JSON.stringify({ league, teams, calls }));
    }).catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `, 'season-error-fallback.sqlite');

  const parsed = JSON.parse(result);
  assert.equal(parsed.league.country, 'England');
  assert.equal(parsed.teams.source, 'football_data');
  assert.equal(parsed.teams.teams[0].name, 'Liverpool FC');
  assert.ok(parsed.calls.some((url) => url.includes('/competitions/PL/teams')));
  assert.ok(parsed.calls.every((url) => !url.includes('/competitions/NAM/teams')));
});

test('team catalogs report fallback provider errors without a TypeError', () => {
  const result = runInFreshProcess(`
    process.env.APIFOOTBALL_KEY = 'test-api-key';
    process.env.FOOTBALL_DATA_KEY = 'test-football-data-key';
    global.fetch = async (input) => {
      const url = new URL(String(input));
      if (url.origin === 'https://v3.football.api-sports.io') {
        return {
          ok: true,
          json: async () => ({
            errors: { plan: 'Free plan does not support this season.' },
            response: [],
          }),
        };
      }
      if (url.pathname === '/v4/competitions') {
        return {
          ok: true,
          json: async () => ({
            competitions: [{
              id: 2021,
              code: 'PL',
              name: 'Premier League',
              area: { name: 'England' },
            }],
          }),
        };
      }
      return { ok: false, status: 403 };
    };
    const db = require('./src/db');
    const tenantId = db.prepare("SELECT id FROM tenants WHERE slug = 'default'").get().id;
    const provider = require('./src/services/footballProvider');
    provider.getTeams({
      tenantId,
      provider: 'api_football',
      providerId: '39',
      leagueName: 'Premier League',
      country: 'England',
      season: 2026,
    }).then(() => {
      process.exitCode = 1;
    }).catch((error) => {
      process.stdout.write(JSON.stringify({ name: error.name, message: error.message }));
    });
  `, 'season-error-no-fallback.sqlite');

  const parsed = JSON.parse(result);
  assert.equal(parsed.name, 'Error');
  assert.match(parsed.message, /Football team providers failed/);
  assert.doesNotMatch(parsed.message, /undefined|length/);
});
