const express = require('express');
const db = require('../db');
const { requireAdmin } = require('../session');
const apiSports = require('../services/apisports');
const { getLiveFixtures, getTodayFixtures, getFixtureDetail } = apiSports;
const footballData = require('../services/football-data');
const footballProvider = require('../services/footballProvider');
const matchSimulation = require('../services/matchSimulation');

const router = express.Router();

function splitProviderId(value) {
  const id = String(value || '');
  const separator = id.indexOf(':');
  if (separator === -1) return { provider: 'api_football', providerId: id };
  return { provider: id.slice(0, separator), providerId: id.slice(separator + 1) };
}

function providerApiId(provider, providerId) {
  return `${provider}:${providerId}`;
}

function providerName(value) {
  const name = String(value || '').toLowerCase();
  if (name.startsWith('football_data')) return 'football_data';
  if (name.startsWith('api_football') || name === 'api-sports') return 'api_football';
  return 'demo';
}

function normalizeCatalogText(value) {
  return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function matchingLeagues(leagues, query) {
  return leagues
    .filter((league) => normalizeCatalogText(league.name).includes(query))
    .sort((left, right) => {
      const leftName = normalizeCatalogText(left.name);
      const rightName = normalizeCatalogText(right.name);
      const exactMatch = Number(leftName !== query) - Number(rightName !== query);
      return exactMatch
        || String(left.country || '').localeCompare(String(right.country || ''))
        || String(left.name || '').localeCompare(String(right.name || ''));
    })
    .slice(0, 50);
}

async function persistLeague(tenantId, league) {
  const apiId = providerApiId(league.provider, league.providerId);
  let row = await db.prepare('SELECT id FROM leagues WHERE tenant_id = ? AND api_id = ? ORDER BY id DESC LIMIT 1')
    .get(tenantId, apiId);
  if (!row) {
    row = await db.prepare('SELECT id FROM leagues WHERE tenant_id = ? AND api_id = ? ORDER BY id DESC LIMIT 1')
      .get(tenantId, league.providerId);
  }
  const timestamp = Date.now();
  if (row) {
    await db.prepare(
      `UPDATE leagues SET name = ?, country = ?, logo = ?, api_id = ?, season = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ?`
    ).run(
      league.name,
      league.country || '',
      league.logo || '',
      apiId,
      Number(league.season) || new Date().getFullYear(),
      timestamp,
      row.id,
      tenantId
    );
  } else {
    const result = await db.prepare(
      `INSERT INTO leagues (tenant_id, name, country, logo, api_id, season, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      tenantId,
      league.name,
      league.country || '',
      league.logo || '',
      apiId,
      Number(league.season) || new Date().getFullYear(),
      timestamp,
      timestamp
    );
    row = { id: result.lastInsertRowid };
  }
  return { ...league, id: String(row.id), api_id: apiId };
}

async function persistTeam(tenantId, leagueId, team) {
  const apiId = providerApiId(team.provider, team.providerId);
  let row = await db.prepare(
    'SELECT id FROM teams WHERE tenant_id = ? AND league_id = ? AND api_id = ? ORDER BY id DESC LIMIT 1'
  ).get(tenantId, leagueId, apiId);
  if (!row) {
    row = await db.prepare(
      'SELECT id FROM teams WHERE tenant_id = ? AND league_id = ? AND api_id = ? ORDER BY id DESC LIMIT 1'
    ).get(tenantId, leagueId, team.providerId);
  }
  const timestamp = Date.now();
  if (row) {
    await db.prepare(
      `UPDATE teams SET league_id = ?, name = ?, short_name = ?, country = ?, logo = ?,
         api_id = ?, active = 1, updated_at = ?
       WHERE id = ? AND tenant_id = ?`
    ).run(leagueId, team.name, team.shortName || team.name, team.country || '', team.logo || '',
      apiId, timestamp, row.id, tenantId);
  } else {
    const result = await db.prepare(
      `INSERT INTO teams
        (tenant_id, league_id, name, short_name, country, logo, api_id, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(tenantId, leagueId, team.name, team.shortName || team.name, team.country || '', team.logo || '',
      apiId, timestamp, timestamp);
    row = { id: result.lastInsertRowid };
  }
  return { ...team, id: String(row.id), api_id: apiId };
}

async function persistPlayers(tenantId, teamId, provider, players) {
  const persisted = [];
  for (const player of players) {
    const apiId = providerApiId(provider, player.providerId);
    let row = await db.prepare('SELECT id FROM players WHERE tenant_id = ? AND team_id = ? AND api_id = ? LIMIT 1')
      .get(tenantId, teamId, apiId);
    if (!row) {
      row = await db.prepare('SELECT id FROM players WHERE tenant_id = ? AND team_id = ? AND api_id = ? LIMIT 1')
        .get(tenantId, teamId, player.providerId);
    }
    if (row) {
      await db.prepare(
        `UPDATE players SET name = ?, position = ?, jersey_number = ?, api_id = ?, active = 1
         WHERE id = ? AND tenant_id = ?`
      ).run(player.name, player.position || '', player.jerseyNumber || '', apiId, row.id, tenantId);
    } else {
      const result = await db.prepare(
        `INSERT INTO players
          (tenant_id, team_id, name, position, jersey_number, api_id, active, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
      ).run(tenantId, teamId, player.name, player.position || '', player.jerseyNumber || '', apiId, Date.now());
      row = { id: result.lastInsertRowid };
    }
    persisted.push({ ...player, id: String(row.id), api_id: apiId });
  }
  return persisted;
}

async function getStoredLeagues(tenantId) {
  return db.prepare(
    `SELECT id, name, country, logo, api_id, season FROM leagues
     WHERE tenant_id = ? ORDER BY name, country`
  ).all(tenantId);
}

async function searchLeagues(tenantId, query) {
  const stored = await getStoredLeagues(tenantId);
  const storedMatches = matchingLeagues(stored, query);
  if (storedMatches.length) {
    return {
      demo: false,
      source: 'Database catalog',
      leagues: storedMatches.map((league) => ({
        ...league,
        id: String(league.id),
        ...splitProviderId(league.api_id),
      })),
    };
  }

  const data = await footballProvider.getLeagues({ tenantId });
  const leagues = [];
  for (const league of matchingLeagues(data.leagues, query)) {
    leagues.push(await persistLeague(tenantId, league));
  }
  return { ...data, leagues };
}

async function syncLeagues(tenantId, force = false) {
  try {
    const data = await footballProvider.getLeagues({ tenantId, force });
    const leagues = [];
    for (const league of data.leagues) {
      leagues.push(await persistLeague(tenantId, league));
    }
    return { ...data, leagues };
  } catch (error) {
    const stored = await getStoredLeagues(tenantId);
    if (stored.length) {
      return {
        demo: false,
        source: 'Database cache',
        stale: true,
        leagues: stored.map((league) => ({
          ...league,
          id: String(league.id),
          ...splitProviderId(league.api_id),
        })),
      };
    }

    const hasProviderKey = Boolean(
      process.env.APIFOOTBALL_KEY
      || process.env.APISPORTS_KEY
      || process.env.FOOTBALL_DATA_KEY
      || process.env.FOOTBALL_DATA_API_KEY
    );
    if (!hasProviderKey) {
      const demo = await apiSports.getLeagues();
      const leagues = [];
      for (const league of demo.leagues || []) {
        leagues.push(await persistLeague(tenantId, {
          ...league,
          provider: 'demo',
          providerId: league.api_id || league.id,
        }));
      }
      return { ...demo, leagues };
    }
    throw error;
  }
}

async function syncTeams(tenantId, league, force = false) {
  const { provider, providerId } = splitProviderId(league.api_id);
  try {
    let data;
    if (provider === 'demo') {
      const demo = await apiSports.getTeams({ leagueId: providerId });
      data = {
        ...demo,
        teams: (demo.teams || []).map((team) => ({
          ...team,
          providerId: team.api_id || team.id,
          provider: 'demo',
        })),
      };
    } else {
      data = await footballProvider.getTeams({
        tenantId,
        provider,
        providerId,
        leagueName: league.name,
        country: league.country,
        season: league.season || new Date().getFullYear(),
        force,
      });
    }
    if (data.teams?.length) {
      const teams = await db.transaction(async () => {
        await db.prepare('UPDATE teams SET active = 0 WHERE tenant_id = ? AND league_id = ?')
          .run(tenantId, league.id);
        const synced = [];
        for (const team of data.teams) {
          synced.push(await persistTeam(tenantId, league.id, {
            ...team,
            provider: providerName(team.provider || data.source),
          }));
        }
        return synced;
      });
      return { ...data, teams };
    }

    const stored = await db.prepare(
      `SELECT id, name, short_name AS shortName, country, logo, api_id
       FROM teams WHERE tenant_id = ? AND league_id = ? AND active = 1 ORDER BY name`
    ).all(tenantId, league.id);
    if (stored.length) {
      return {
        demo: false,
        source: 'Database cache',
        stale: true,
        teams: stored.map((team) => ({
          ...team,
          id: String(team.id),
          ...splitProviderId(team.api_id),
        })),
      };
    }
    return { ...data, teams: [] };
  } catch (error) {
    const stored = await db.prepare(
      `SELECT id, name, short_name AS shortName, country, logo, api_id
       FROM teams WHERE tenant_id = ? AND league_id = ? AND active = 1 ORDER BY name`
    ).all(tenantId, league.id);
    if (stored.length) {
      return {
        demo: false,
        source: 'Database cache',
        stale: true,
        teams: stored.map((team) => ({
          ...team,
          id: String(team.id),
          ...splitProviderId(team.api_id),
        })),
      };
    }
    throw error;
  }
}

router.get('/leagues/search', requireAdmin, async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const normalizedQuery = normalizeCatalogText(query);
  if (query.length > 80 || normalizedQuery.length < 2) {
    return res.status(400).json({ error: 'Enter at least two characters to search leagues.' });
  }
  try {
    res.json(await searchLeagues(req.tenant.id, normalizedQuery));
  } catch (err) {
    res.status(err.status || 502).json({ error: `Could not search leagues: ${err.message}` });
  }
});

router.get('/leagues', requireAdmin, async (req, res) => {
  try {
    res.json(await syncLeagues(req.tenant.id, req.query.refresh === '1'));
  } catch (err) {
    res.status(err.status || 502).json({ error: `Could not load leagues: ${err.message}` });
  }
});

router.get('/teams', requireAdmin, async (req, res) => {
  const leagueId = Number(req.query.leagueId);
  if (!Number.isSafeInteger(leagueId) || leagueId <= 0) {
    return res.status(400).json({ error: 'A valid leagueId is required.' });
  }
  try {
    const league = await db.prepare(
      'SELECT id, name, country, api_id, season FROM leagues WHERE id = ? AND tenant_id = ?'
    ).get(leagueId, req.tenant.id);
    if (!league) return res.status(404).json({ error: 'League not found.' });
    const data = await syncTeams(req.tenant.id, league, req.query.refresh === '1');
    res.json({ ...data, league: { id: String(league.id), name: league.name, country: league.country } });
  } catch (err) {
    res.status(err.status || 502).json({ error: `Could not load teams: ${err.message}` });
  }
});

router.get('/players', requireAdmin, async (req, res) => {
  const teamId = Number(req.query.teamId);
  if (!Number.isSafeInteger(teamId) || teamId <= 0) {
    return res.status(400).json({ error: 'A valid teamId is required.' });
  }
  try {
    const team = await db.prepare(
      `SELECT teams.id, teams.name, teams.logo, teams.api_id, teams.league_id,
          leagues.name AS league_name, leagues.country AS league_country
       FROM teams JOIN leagues ON leagues.id = teams.league_id
       WHERE teams.id = ? AND teams.tenant_id = ? AND teams.active = 1`
    ).get(teamId, req.tenant.id);
    if (!team) return res.status(404).json({ error: 'Team not found.' });
    const { provider, providerId } = splitProviderId(team.api_id);
    let players;
    let source = 'Database cache';
    if (provider === 'demo') {
      const demo = await apiSports.getSquad({ teamId: providerId });
      players = (demo.players || []).map((player) => ({
        ...player,
        providerId: player.api_id || player.id,
      }));
      source = demo.source || 'Demo';
    } else {
      const squad = await footballProvider.getSquad({
        tenantId: req.tenant.id,
        provider,
        providerId,
        teamName: team.name,
        leagueName: team.league_name,
        country: team.league_country,
        force: req.query.refresh === '1',
      });
      players = squad.players;
      source = squad.source;
    }
    let persistedPlayers = [];
    if (players.length && source !== 'Database cache') {
      const playerProvider = providerName(source) === 'demo' ? providerName(provider) : providerName(source);
      persistedPlayers = await db.transaction(async () => {
        await db.prepare('UPDATE players SET active = 0 WHERE tenant_id = ? AND team_id = ?')
          .run(req.tenant.id, team.id);
        return persistPlayers(req.tenant.id, team.id, playerProvider, players);
      });
    }
    if (!persistedPlayers.length) {
      persistedPlayers = await db.prepare(
        `SELECT id, name, position, jersey_number AS jerseyNumber, api_id
         FROM players WHERE tenant_id = ? AND team_id = ? AND active = 1 ORDER BY name`
      ).all(req.tenant.id, team.id);
      persistedPlayers = persistedPlayers.map((player) => ({ ...player, id: String(player.id) }));
      if (persistedPlayers.length) source = 'Database cache';
    }
    res.json({
      demo: source === 'Demo',
      source,
      team: { id: String(team.id), name: team.name, logo: team.logo || '' },
      players: persistedPlayers,
    });
  } catch (err) {
    const stored = await db.prepare(
      `SELECT id, name, position, jersey_number AS jerseyNumber, api_id
       FROM players WHERE tenant_id = ? AND team_id = ? AND active = 1 ORDER BY name`
    ).all(req.tenant.id, teamId);
    if (stored.length) {
      return res.json({
        demo: false,
        source: 'Database cache',
        stale: true,
        team: { id: String(teamId) },
        players: stored.map((player) => ({ ...player, id: String(player.id) })),
      });
    }
    res.status(err.status || 502).json({ error: `Could not load players: ${err.message}` });
  }
});

router.get('/:id/stats', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid match id.' });
  const match = await db.prepare('SELECT * FROM matches WHERE id = ? AND tenant_id = ?')
    .get(id, req.tenant.id);
  if (!match) return res.status(404).json({ error: 'Match not found.' });
  res.json({ match: matchSimulation.toApiMatch(match) });
});

router.get('/live', async (req, res) => {
  try {
    res.json(await footballProvider.getLiveMatches({
      tenantId: req.tenant.id,
      force: req.query.refresh === '1',
    }));
  } catch (err) {
    res.status(err.status || 502).json({ error: `Could not load live matches: ${err.message}` });
  }
});

router.get('/today', async (req, res) => {
  try {
    res.json(await getTodayFixtures());
  } catch (err) {
    res.status(502).json({ error: `Could not load today's matches: ${err.message}` });
  }
});

router.get('/sources/:tab', async (req, res) => {
  if (!['live', 'today'].includes(req.params.tab)) return res.status(400).json({ error: 'Invalid matches tab.' });
  const force = req.query.refresh === '1';
  const primary = req.params.tab === 'live'
    ? () => footballProvider.getLiveMatches({ tenantId: req.tenant.id, force })
    : () => getTodayFixtures(force);
  const secondary = req.params.tab === 'live'
    ? async () => {
      const live = await footballData.getLiveFixtures();
      if (live.matches.length) return live;
      const today = await footballData.getTodayFixtures();
      return { ...today, fallback: 'today' };
    }
    : () => footballData.getTodayFixtures();
  const results = await Promise.allSettled([primary(force), secondary()]);
  res.json({ sources: results.map((result, index) => ({
    source: index === 0 ? 'Live feed' : 'Backup live feed',
    configured: index === 0
      ? Boolean(process.env.APIFOOTBALL_KEY || process.env.APISPORTS_KEY)
      : footballData.isConfigured(),
    data: result.status === 'fulfilled'
      ? result.value
      : { matches: [], unavailable: true, error: process.env.NODE_ENV === 'development' ? result.reason.message : undefined },
  })) });
});

router.get('/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid fixture id.' });
  try {
    res.json(await getFixtureDetail(id));
  } catch (err) {
    res.status(err.status || 502).json({ error: `Could not load fixture: ${err.message}` });
  }
});

router.post('/admin/populate-teams', requireAdmin, async (req, res) => {
  const leagueId = Number(req.body?.leagueId);
  if (!Number.isSafeInteger(leagueId) || leagueId <= 0) {
    return res.status(400).json({ error: 'A valid leagueId is required.' });
  }
  const league = await db.prepare(
    'SELECT id, name, country, api_id, season FROM leagues WHERE id = ? AND tenant_id = ?'
  ).get(leagueId, req.tenant.id);
  if (!league) return res.status(404).json({ error: 'League not found.' });
  const before = await db.prepare('SELECT count(*) AS count FROM teams WHERE tenant_id = ? AND league_id = ?')
    .get(req.tenant.id, leagueId);
  const data = await syncTeams(req.tenant.id, league, true);
  res.json({
    ok: true,
    inserted: Math.max(0, data.teams.length - Number(before.count)),
    total: data.teams.length,
    source: data.source,
    league: data.league || league,
  });
});

router.post('/admin/populate-leagues', requireAdmin, async (req, res) => {
  const before = await getStoredLeagues(req.tenant.id);
  const data = await syncLeagues(req.tenant.id, true);
  res.json({
    ok: true,
    inserted: Math.max(0, data.leagues.length - before.length),
    total: data.leagues.length,
    source: data.source,
  });
});

module.exports = router;
