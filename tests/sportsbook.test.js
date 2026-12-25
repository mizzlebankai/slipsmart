const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('sportsbook bet placement and live simulation settlement flow', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slipsmart-scope-'));
  process.env.NODE_ENV = 'test';
  process.env.PORT = '0';
  process.env.SLIPSMART_DB_PATH = path.join(dir, 'sportsbook.db');
  process.env.ADMIN_EMAILS = 'admin@example.test';
  process.env.FIREBASE_PROJECT_ID = '';
  process.env.SUPERADMIN_EMAIL = '';
  process.env.APIFOOTBALL_KEY = 'test-api-key';

  const db = require('../src/db');
  const server = require('../server');
  const sportsbook = require('../src/routes/sportsbook');
  const nativeFetch = global.fetch;
  global.fetch = async (input, options) => {
    const url = new URL(String(input));
    if (url.origin !== 'https://v3.football.api-sports.io') return nativeFetch(input, options);
    if (url.pathname === '/leagues') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: [{
            league: { id: 39, name: 'Premier League', country: 'England', logo: 'https://example.test/league.png' },
            seasons: [{ year: 2026, current: true }],
          }],
        }),
      };
    }
    if (url.pathname === '/teams') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: [
            { team: { id: 42, name: 'Arsenal', code: 'ARS', logo: 'https://example.test/arsenal.png' } },
            { team: { id: 49, name: 'Chelsea', code: 'CHE', logo: 'https://example.test/chelsea.png' } },
          ],
        }),
      };
    }
    if (url.pathname === '/players/squads') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: [{
            players: [{ player: { id: 2710, name: 'Squad Player', position: 'Forward', number: 9 } }],
          }],
        }),
      };
    }
    throw new Error(`Unexpected API-Football request: ${url}`);
  };
  const httpServer = await server.startServer();
  t.after(async () => {
    await new Promise((resolve) => httpServer.close(resolve));
    global.fetch = nativeFetch;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${httpServer.address().port}`;
  let response = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.test', name: 'Admin', password: 'secret1' }),
  });
  assert.equal(response.status, 201);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const user = db.prepare('SELECT id FROM users WHERE email = ?').get('admin@example.test');
  db.prepare("UPDATE users SET status = 'active', balance = 10000, kyc_status = 'verified' WHERE id = ?")
    .run(user.id);

  response = await fetch(`${base}/api/matches/leagues/search?q=Premier%20League`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const searchData = await response.json();
  assert.equal(searchData.leagues.length, 1);
  assert.equal(searchData.leagues[0].name, 'Premier League');

  // Provider data is persisted using local database IDs so match foreign keys remain valid.
  response = await fetch(`${base}/api/matches/leagues`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const leagueData = await response.json();
  assert.equal(leagueData.source, 'api_football');
  const league = leagueData.leagues[0];
  assert.equal(league.name, 'Premier League');
  assert.notEqual(league.id, '39');

  response = await fetch(`${base}/api/matches/teams?leagueId=${league.id}`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const teamData = await response.json();
  assert.equal(teamData.teams.length, 2);
  const homeTeam = teamData.teams.find((team) => team.name === 'Arsenal');
  const awayTeam = teamData.teams.find((team) => team.name === 'Chelsea');
  assert.ok(homeTeam && awayTeam);
  assert.equal(homeTeam.logo, 'https://example.test/arsenal.png');
  assert.equal(awayTeam.logo, 'https://example.test/chelsea.png');
  assert.notEqual(homeTeam.id, '42');

  response = await fetch(`${base}/api/matches/players?teamId=${homeTeam.id}`, { headers: { cookie } });
  assert.equal(response.status, 200);
  const squad = await response.json();
  assert.equal(squad.players[0].name, 'Squad Player');
  assert.ok(db.prepare('SELECT id FROM players WHERE id = ?').get(squad.players[0].id));

  response = await fetch(`${base}/api/admin/matches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      league: league.name,
      leagueId: league.id,
      homeTeam: homeTeam.name,
      awayTeam: awayTeam.name,
      homeTeamId: homeTeam.id,
      awayTeamId: awayTeam.id,
      homeOdds: 200,
      drawOdds: 300,
      awayOdds: 400,
      kickoffAt: Date.now() + 86_400_000,
      simulationTarget: 'home',
    }),
  });
  assert.equal(response.status, 201);
  const catalogMatch = await response.json();
  const persistedMatch = db.prepare(
    `SELECT id, home_team_logo, away_team_logo FROM matches
     WHERE id = ? AND league_id = ? AND home_team_id = ? AND away_team_id = ?`
  ).get(catalogMatch.id, league.id, homeTeam.id, awayTeam.id);
  assert.ok(persistedMatch);
  assert.equal(persistedMatch.home_team_logo, homeTeam.logo);
  assert.equal(persistedMatch.away_team_logo, awayTeam.logo);
  response = await fetch(`${base}/api/admin/matches/${catalogMatch.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ status: 'live' }),
  });
  assert.equal(response.status, 200);
  db.prepare('UPDATE matches SET simulation_started_at = ? WHERE id = ?')
    .run(Date.now() - 16 * 60 * 1000, catalogMatch.id);
  await sportsbook.syncMatchSimulation();
  assert.ok(db.prepare(
    "SELECT id FROM match_events WHERE match_id = ? AND type = 'Goal' AND player_id IS NOT NULL"
  ).get(catalogMatch.id));

  // Create a scheduled match to place a bet on.
  response = await fetch(`${base}/api/admin/matches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      league: 'Premier League',
      homeTeam: 'Arsenal',
      awayTeam: 'Chelsea',
      homeOdds: 200,
      drawOdds: 300,
      awayOdds: 400,
      kickoffAt: Date.now() + 86_400_000,
      simulationTarget: 'home',
    }),
  });
  assert.equal(response.status, 201);
  const match = await response.json();

  // Place a bet while the match is scheduled.
  response = await fetch(`${base}/api/bets`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ stake: 1000, legs: [{ matchId: match.id, selection: 'home' }] }),
  });
  assert.equal(response.status, 201);
  const bet = await response.json();
  assert.equal(bet.potentialPayout, 2000);

  // Create a live simulation match with a home-win target.
  response = await fetch(`${base}/api/admin/matches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      league: 'Premier League',
      homeTeam: 'Simulation A',
      awayTeam: 'Simulation B',
      homeOdds: 200,
      drawOdds: 300,
      awayOdds: 400,
      kickoffAt: Date.now() + 86_400_000,
      simulationTarget: 'home',
    }),
  });
  assert.equal(response.status, 201);
  const simulationMatch = await response.json();

  // Start the live simulation (admin does not decide when it ends).
  response = await fetch(`${base}/api/admin/matches/${simulationMatch.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ status: 'live' }),
  });
  assert.equal(response.status, 200);
  const simulation = db.prepare(
    'SELECT simulation_started_at, simulation_duration_ms, events_json FROM matches WHERE id = ?'
  ).get(simulationMatch.id);
  assert.ok(simulation.simulation_started_at);
  assert.ok(simulation.simulation_duration_ms > 0);

  // The admin picks which player scores a goal during the live match.
  response = await fetch(`${base}/api/admin/matches/${simulationMatch.id}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      type: 'Goal', team: 'home', playerName: 'Noah Mensah',
      detail: 'Goal', minute: 10,
    }),
  });
  assert.equal(response.status, 200);

  // Fast-forward the clock so the match finishes automatically.
  db.prepare(
    'UPDATE matches SET simulation_started_at = ? WHERE id = ?'
  ).run(Date.now() - 16 * 60 * 1000, simulationMatch.id);
  await sportsbook.syncMatchSimulation();
  const finishedSimulation = db.prepare(
    'SELECT status, result, minute, home_goals, away_goals, simulation_settled FROM matches WHERE id = ?'
  ).get(simulationMatch.id);
  assert.equal(finishedSimulation.status, 'finished');
  assert.equal(finishedSimulation.result, 'home');
  assert.ok(finishedSimulation.home_goals > finishedSimulation.away_goals);
  assert.equal(finishedSimulation.minute, 90);
  assert.equal(finishedSimulation.simulation_settled, 1);
  assert.ok(db.prepare('SELECT count(*) AS count FROM match_events WHERE match_id = ?')
    .get(simulationMatch.id).count >= 20);

  for (const target of ['draw', 'away']) {
    response = await fetch(`${base}/api/admin/matches`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        league: 'Premier League',
        homeTeam: `Target ${target} home`,
        awayTeam: `Target ${target} away`,
        homeOdds: 200,
        drawOdds: 300,
        awayOdds: 400,
        kickoffAt: Date.now() + 86_400_000,
        simulationTarget: target,
      }),
    });
    assert.equal(response.status, 201);
    const targetMatch = await response.json();
    response = await fetch(`${base}/api/admin/matches/${targetMatch.id}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ status: 'live' }),
    });
    assert.equal(response.status, 200);
    db.prepare('UPDATE matches SET simulation_started_at = ? WHERE id = ?')
      .run(Date.now() - 16 * 60 * 1000, targetMatch.id);
    await sportsbook.syncMatchSimulation();
    assert.equal(
      db.prepare('SELECT result FROM matches WHERE id = ?').get(targetMatch.id).result,
      target
    );
  }

  // Finish the betting match so the pending bet settles automatically.
  response = await fetch(`${base}/api/admin/matches/${match.id}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ status: 'live' }),
  });
  assert.equal(response.status, 200);
  response = await fetch(`${base}/api/admin/matches/${match.id}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      type: 'Goal', team: 'home', playerName: 'Kwame Boateng',
      detail: 'Goal', minute: 22,
    }),
  });
  assert.equal(response.status, 200);
  db.prepare(
    'UPDATE matches SET simulation_started_at = ? WHERE id = ?'
  ).run(Date.now() - 16 * 60 * 1000, match.id);
  await sportsbook.syncMatchSimulation();
  const settledMatch = db.prepare(
    'SELECT status, result, home_goals, away_goals FROM matches WHERE id = ?'
  ).get(match.id);
  assert.equal(settledMatch.status, 'finished');
  assert.equal(settledMatch.result, 'home');
  assert.ok(settledMatch.home_goals >= 1);

  assert.equal(db.prepare('SELECT status FROM bets WHERE id = ?').get(bet.id).status, 'won');
  assert.equal(db.prepare('SELECT balance FROM users WHERE id = ?').get(user.id).balance, 11000);

  response = await fetch(`${base}/api/admin/matches/${match.id}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json', cookie },
  });
  assert.equal(response.status, 409);

  // Deleting a finished match is allowed.
  response = await fetch(`${base}/api/admin/matches/${simulationMatch.id}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json', cookie },
  });
  assert.equal(response.status, 200);
  assert.equal(db.prepare('SELECT id FROM matches WHERE id = ?').get(simulationMatch.id), undefined);

  // Manual result setting is disabled; results come from goals added live.
  response = await fetch(`${base}/api/admin/matches/${match.id}/result`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ result: 'home', homeGoals: 2, awayGoals: 1, minute: 90 }),
  });
  assert.equal(response.status, 405);

  const reference = 'DEP-TEST-1';
  db.prepare(
    `INSERT INTO payment_events
      (tenant_id, user_id, purpose, amount, currency, reference, status, created_at)
     VALUES (1, ?, 'deposit', 500, 'GHS', ?, 'pending', ?)`
  ).run(user.id, reference, Date.now());
  await sportsbook.fulfillPayment(reference, {
    purpose: 'deposit',
    amount: 500,
    currency: 'GHS',
    transactionId: 123,
  });
  await sportsbook.fulfillPayment(reference, {
    purpose: 'deposit',
    amount: 500,
    currency: 'GHS',
    transactionId: 123,
  });
  assert.equal(db.prepare('SELECT balance FROM users WHERE id = ?').get(user.id).balance, 11500);
  assert.equal(db.prepare("SELECT count(*) AS count FROM ledger_entries WHERE reference = 'pay:DEP-TEST-1'")
    .get().count, 1);

  const kycForm = new FormData();
  kycForm.append('fullName', 'Admin');
  kycForm.append('dateOfBirth', '1990-01-01');
  kycForm.append('documentType', 'ghana_card');
  kycForm.append('document', new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'ghana-card.pdf');
  kycForm.append('consent', 'true');
  response = await fetch(`${base}/api/kyc`, {
    method: 'POST',
    headers: { cookie },
    body: kycForm,
  });
  assert.equal(response.status, 201);
  const submission = db.prepare(
    "SELECT id, document_path FROM kyc_submissions WHERE user_id = ? AND status = 'pending'"
  ).get(user.id);
  assert.ok(submission);

  response = await fetch(`${base}/api/admin/kyc/${submission.id}/document`, {
    headers: { cookie },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/pdf');

  response = await fetch(`${base}/api/admin/kyc/${submission.id}/review`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ status: 'verified' }),
  });
  assert.equal(response.status, 200);
  assert.equal(db.prepare('SELECT kyc_status FROM users WHERE id = ?').get(user.id).kyc_status, 'verified');
});
