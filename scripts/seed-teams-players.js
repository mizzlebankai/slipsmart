// SlipSmart seed script: populates leagues, teams, players tables
// Run: node scripts/seed-teams-players.js

require('dotenv').config();
const { LEAGUES } = require('./seed-data');
const db = require('../src/db');

function toNum(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

async function main() {
  await db.initialize();

  const timestamp = Date.now();
  const defaultTenant = await db.getTenantBySlug('default');
  if (!defaultTenant) {
    throw new Error('Default tenant not found.');
  }
  const tenantId = toNum(defaultTenant.id);
  console.log('tenantId:', tenantId, typeof tenantId);

  for (const league of LEAGUES) {
    const existingLeague = await db.prepare(
      'SELECT id FROM leagues WHERE tenant_id = ? AND api_id = ?'
    ).get(tenantId, league.api_id);

    let leagueId;
    if (existingLeague) {
      leagueId = toNum(existingLeague.id);
      await db.prepare(
        `UPDATE leagues SET name = ?, country = ?, logo = ?, updated_at = ?
         WHERE id = ?`
      ).run(league.name, league.country, league.logo, timestamp, leagueId);
    } else {
      await db.prepare(
        `INSERT INTO leagues (tenant_id, name, country, logo, api_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(tenantId, league.name, league.country, league.logo, league.api_id, timestamp, timestamp);
      const lr = await db.prepare(
        'SELECT id FROM leagues WHERE tenant_id = ? AND api_id = ? ORDER BY id DESC LIMIT 1'
      ).get(tenantId, league.api_id);
      leagueId = toNum(lr.id);
    }

    for (const team of league.teams) {
      const existingTeam = await db.prepare(
        'SELECT id FROM teams WHERE tenant_id = ? AND api_id = ?'
      ).get(tenantId, team.api_id);

      let teamId;
      if (existingTeam) {
        teamId = toNum(existingTeam.id);
        await db.prepare(
          `UPDATE teams SET name = ?, short_name = ?, country = ?, logo = ?, league_id = ?,
           active = 1, updated_at = ? WHERE id = ?`
        ).run(team.name, team.shortName, league.country, team.logo, leagueId, timestamp, teamId);
      } else {
        await db.prepare(
          `INSERT INTO teams (tenant_id, league_id, name, short_name, country, logo, api_id, active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        ).run(tenantId, leagueId, team.name, team.shortName, league.country, team.logo, team.api_id, timestamp, timestamp);
        const tr = await db.prepare(
          'SELECT id FROM teams WHERE tenant_id = ? AND api_id = ? ORDER BY id DESC LIMIT 1'
        ).get(tenantId, team.api_id);
        teamId = toNum(tr.id);
      }

      const existingPlayerNames = await db.prepare(
        'SELECT name FROM players WHERE tenant_id = ? AND team_id = ?'
      ).all(tenantId, teamId);
      const existingNames = new Set(existingPlayerNames.map((r) => r.name));

      for (const player of team.players) {
        if (existingNames.has(player.name)) continue;
        await db.prepare(
          `INSERT INTO players (tenant_id, team_id, name, position, jersey_number, api_id, active, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
        ).run(tenantId, teamId, player.name, player.position, player.jerseyNumber, player.api_id, timestamp);
      }
    }
    console.log(`Seeded ${league.name}: ${league.teams.length} teams`);
  }

  console.log('Seed complete.');
  process.exit(0);
}

main().catch((err) => {
  console.error('[seed]', err);
  process.exit(1);
});
