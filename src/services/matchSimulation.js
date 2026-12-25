const db = require('../db');

const DEFAULT_DURATION_MS = 15 * 60 * 1000;
const MATCH_MINUTE = 90;

function hashSeed(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state += 0x6D2B79F5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function simulationDurationMs() {
  const configured = Number(process.env.MATCH_SIMULATION_DURATION_MS);
  return Number.isSafeInteger(configured) && configured >= 30_000
    ? configured
    : DEFAULT_DURATION_MS;
}

function parseEvents(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined || value === '') return [];
  if (typeof value !== 'string') throw new TypeError('Stored match events must be JSON text or an array.');
  let events;
  try {
    events = JSON.parse(value);
  } catch (error) {
    throw new Error('Stored match event schedule is invalid JSON.', { cause: error });
  }
  if (!Array.isArray(events)) throw new TypeError('Stored match event schedule must be a JSON array.');
  return events;
}

function resultFromGoals(homeGoals, awayGoals) {
  if (homeGoals === awayGoals) return 'draw';
  return homeGoals > awayGoals ? 'home' : 'away';
}

function scoringTeam(event) {
  if (event.type !== 'Own goal') return event.team;
  return event.team === 'home' ? 'away' : 'home';
}

function createAmbientEvents(match, seed, homePlayers, awayPlayers) {
  const random = seededRandom(seed);
  const routineEvents = [
    ['Foul', 'Foul'],
    ['Foul', 'Free kick awarded'],
    ['Foul', 'Foul'],
    ['Foul', 'Free kick awarded'],
    ['Foul', 'Foul'],
    ['Foul', 'Free kick awarded'],
    ['Shot', 'Shot on target'],
    ['Shot', 'Shot on target'],
    ['Shot', 'Shot on target'],
    ['Shot', 'Shot on target'],
    ['Shot', 'Shot blocked'],
    ['Shot', 'Shot blocked'],
    ['Shot', 'Shot wide'],
    ['Shot', 'Shot wide'],
    ['Corner', 'Corner kick'],
    ['Corner', 'Corner kick'],
    ['Corner', 'Corner kick'],
    ['Corner', 'Corner kick'],
    ['Corner', 'Corner kick'],
    ['Corner', 'Corner kick'],
    ['Yellow card', 'Yellow card'],
    ['Yellow card', 'Yellow card'],
    ['Save', 'Goalkeeper save'],
    ['Save', 'Goalkeeper save'],
    ['Save', 'Goalkeeper save'],
    ['Offside', 'Offside'],
    ['Offside', 'Offside'],
    ['Substitution', 'Substitution'],
    ['Substitution', 'Substitution'],
    ['Injury', 'Player receiving treatment'],
    ['Penalty', 'Penalty awarded'],
  ];
  const target = ['home', 'draw', 'away'].includes(match.simulation_target)
    ? match.simulation_target
    : 'draw';
  let homeGoals = 0;
  let awayGoals = 0;
  if (target === 'home') {
    homeGoals = 1 + Math.floor(random() * 3);
    awayGoals = Math.floor(random() * homeGoals);
  } else if (target === 'away') {
    awayGoals = 1 + Math.floor(random() * 3);
    homeGoals = Math.floor(random() * awayGoals);
  } else {
    const score = random();
    homeGoals = score < 0.2 ? 0 : score < 0.68 ? 1 : score < 0.94 ? 2 : 3;
    awayGoals = homeGoals;
  }

  const events = [];
  for (let index = 0; index < 32; index += 1) {
    const [type, detail] = routineEvents[Math.floor(random() * routineEvents.length)];
    const team = random() < 0.5 ? 'home' : 'away';
    events.push({
      id: `${match.id}-ambient-${seed}-${index}`,
      minute: 2 + Math.floor(random() * 88),
      type,
      team,
      detail,
      playerId: null,
      playerName: '',
      x: team === 'home' ? 60 + Math.floor(random() * 35) : 5 + Math.floor(random() * 35),
      y: 12 + Math.floor(random() * 76),
      occurred: false,
    });
  }

  const goalMinutes = new Set();
  while (goalMinutes.size < homeGoals + awayGoals) {
    goalMinutes.add(3 + Math.floor(random() * 86));
  }
  const orderedGoalMinutes = [...goalMinutes].sort((left, right) => left - right);
  const goals = [
    ...Array.from({ length: homeGoals }, () => 'home'),
    ...Array.from({ length: awayGoals }, () => 'away'),
  ];
  for (let index = goals.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [goals[index], goals[swapIndex]] = [goals[swapIndex], goals[index]];
  }
  for (let index = 0; index < goals.length; index += 1) {
    const team = goals[index];
    const players = team === 'home' ? homePlayers : awayPlayers;
    const player = players.length ? players[Math.floor(random() * players.length)] : null;
    events.push({
      id: `${match.id}-goal-${seed}-${index}`,
      minute: orderedGoalMinutes[index],
      type: 'Goal',
      team,
      detail: player ? `Goal - ${player.name}` : 'Goal',
      playerId: player?.id || null,
      playerName: player?.name || '',
      x: team === 'home' ? 82 + Math.floor(random() * 13) : 5 + Math.floor(random() * 13),
      y: 30 + Math.floor(random() * 40),
      occurred: false,
    });
  }

  events.sort((left, right) => left.minute - right.minute);
  return events;
}

async function startMatch(match) {
  const now = Date.now();
  await db.transaction(async () => {
    const current = await db.prepare(
      "SELECT * FROM matches WHERE id = ? AND tenant_id = ? AND status = 'scheduled' FOR UPDATE"
    ).get(match.id, match.tenant_id);
    if (!current) {
      const error = new Error('Only scheduled matches can be started.');
      error.status = 409;
      throw error;
    }
    const [homePlayers, awayPlayers] = await Promise.all([
      current.home_team_id
        ? db.prepare('SELECT id, name FROM players WHERE tenant_id = ? AND team_id = ? AND active = 1')
          .all(current.tenant_id, current.home_team_id)
        : [],
      current.away_team_id
        ? db.prepare('SELECT id, name FROM players WHERE tenant_id = ? AND team_id = ? AND active = 1')
          .all(current.tenant_id, current.away_team_id)
        : [],
    ]);
    const seed = hashSeed(`${current.id}:${now}`);
    const ambientEvents = createAmbientEvents(current, seed, homePlayers, awayPlayers);
    await db.prepare(
      `UPDATE matches
       SET status = 'live', result = NULL, minute = 0, home_goals = 0, away_goals = 0,
           home_corners = 0, away_corners = 0, activity = 'Kick-off', scorer = '',
           simulation_started_at = ?, simulation_duration_ms = ?, events_json = ?,
           home_possession = 50, away_possession = 50, simulation_settled = false,
           updated_at = ?
       WHERE id = ? AND tenant_id = ? AND status = 'scheduled'`
    ).run(now, simulationDurationMs(), JSON.stringify(ambientEvents), now, current.id, current.tenant_id);
  });
  return db.prepare('SELECT * FROM matches WHERE id = ?').get(match.id);
}

function applyEvent(state, event) {
  event.occurred = true;
  state.latestEvent = event;
  if (event.type === 'Goal' || event.type === 'Own goal') {
    const team = scoringTeam(event);
    if (team === 'home') state.homeGoals += 1;
    else state.awayGoals += 1;
    const scorer = event.type === 'Own goal'
      ? `Own goal${event.playerName ? ` - ${event.playerName}` : ''}`
      : event.playerName || event.player;
    if (scorer) state.scorers.push(scorer);
  }
  if (event.type === 'Corner') {
    if (event.team === 'home') state.homeCorners += 1;
    else state.awayCorners += 1;
  }

  const possessionBoost = {
    Goal: 5,
    'Own goal': 5,
    Shot: 3,
    Corner: 2,
    Save: 1,
    Foul: 0,
    'Yellow card': 0,
    Offside: 0,
    Substitution: 0,
    Injury: 0,
  }[event.type] || 0;
  if (possessionBoost) {
    const nextHome = event.team === 'home'
      ? state.homePossession + possessionBoost
      : state.homePossession - possessionBoost;
    state.homePossession = Math.max(35, Math.min(65, nextHome));
    state.awayPossession = 100 - state.homePossession;
  }
}

async function tickLiveMatches(now = Date.now()) {
  const matches = await db.prepare(
    "SELECT * FROM matches WHERE status = 'live' AND simulation_started_at IS NOT NULL"
  ).all();
  const finished = [];

  for (const candidate of matches) {
    const updated = await db.transaction(async () => {
      const match = await db.prepare(
        "SELECT * FROM matches WHERE id = ? AND status = 'live' FOR UPDATE"
      ).get(candidate.id);
      if (!match) return null;

      const startedAt = Number(match.simulation_started_at);
      const durationMs = Number(match.simulation_duration_ms) || DEFAULT_DURATION_MS;
      const elapsedMs = Math.max(0, now - startedAt);
      const complete = elapsedMs >= durationMs;
      const minute = complete
        ? MATCH_MINUTE
        : Math.min(MATCH_MINUTE - 1, Math.floor((elapsedMs / durationMs) * MATCH_MINUTE));
      const events = parseEvents(match.events_json);
      const state = {
        homeGoals: Number(match.home_goals) || 0,
        awayGoals: Number(match.away_goals) || 0,
        homeCorners: Number(match.home_corners) || 0,
        awayCorners: Number(match.away_corners) || 0,
        homePossession: Number(match.home_possession) || 50,
        awayPossession: Number(match.away_possession) || 50,
        scorers: match.scorer ? match.scorer.split(',').map((value) => value.trim()).filter(Boolean) : [],
        latestEvent: null,
      };
      const newlyOccurred = [];

      for (const event of events) {
        if (!event.occurred && event.minute <= minute) {
          applyEvent(state, event);
          newlyOccurred.push(event);
        }
      }

      const result = complete ? resultFromGoals(state.homeGoals, state.awayGoals) : null;
      const activity = complete
        ? 'Full time'
        : state.latestEvent?.detail || match.activity || 'Match in progress';
      const scorer = state.scorers.join(', ');
      const status = complete ? 'finished' : 'live';

      await db.prepare(
        `UPDATE matches
         SET status = ?, result = ?, minute = ?, home_goals = ?, away_goals = ?,
             home_corners = ?, away_corners = ?, activity = ?, scorer = ?,
             events_json = ?, home_possession = ?, away_possession = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND status = 'live'`
      ).run(
        status,
        result,
        minute,
        state.homeGoals,
        state.awayGoals,
        state.homeCorners,
        state.awayCorners,
        activity,
        scorer,
        JSON.stringify(events),
        state.homePossession,
        state.awayPossession,
        now,
        match.id,
        match.tenant_id
      );

      for (const event of newlyOccurred) {
        await db.prepare(
          `INSERT INTO match_events
            (tenant_id, match_id, minute, type, team, player_id, player_name, detail, occurred, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
        ).run(
          match.tenant_id,
          match.id,
          event.minute,
          event.type,
          event.team,
          event.playerId || null,
          event.playerName || '',
          event.detail || event.type,
          now
        );
      }

      if (!complete) return null;
      return {
        ...match,
        status,
        result,
        minute,
        home_goals: state.homeGoals,
        away_goals: state.awayGoals,
        home_corners: state.homeCorners,
        away_corners: state.awayCorners,
        activity,
        scorer,
        events_json: JSON.stringify(events),
        home_possession: state.homePossession,
        away_possession: state.awayPossession,
      };
    });
    if (updated) finished.push(updated);
  }

  return finished;
}

async function addMatchEvent(matchId, tenantId, { type, team, playerId, playerName, detail, minute }) {
  if (!['home', 'away'].includes(team)) throw new Error('Invalid team.');
  if (minute < 0 || minute > MATCH_MINUTE) throw new Error('Minute must be between 0 and 90.');
  if (playerId !== null && playerId !== undefined
    && (!Number.isSafeInteger(Number(playerId)) || Number(playerId) <= 0)) {
    throw new Error('Invalid player.');
  }

  await db.transaction(async () => {
    const match = await db.prepare('SELECT * FROM matches WHERE id = ? AND tenant_id = ? FOR UPDATE')
      .get(matchId, tenantId);
    if (!match) {
      const error = new Error('Match not found.');
      error.status = 404;
      throw error;
    }
    if (match.status !== 'live') {
      const error = new Error('Match is not live.');
      error.status = 409;
      throw error;
    }

    let selectedPlayerName = String(playerName || '').trim();
    if (playerId !== null && playerId !== undefined) {
      const expectedTeamId = team === 'home' ? match.home_team_id : match.away_team_id;
      const player = await db.prepare(
        'SELECT name FROM players WHERE id = ? AND tenant_id = ? AND team_id = ? AND active = 1'
      ).get(Number(playerId), tenantId, expectedTeamId);
      if (!player) {
        const error = new Error('Selected player does not belong to this team.');
        error.status = 400;
        throw error;
      }
      selectedPlayerName = player.name;
    }

    const now = Date.now();
    let eventDetail = String(detail || type).trim();
    if (selectedPlayerName
      && ['Goal', 'Own goal'].includes(type)
      && eventDetail.toLowerCase() === type.toLowerCase()) {
      eventDetail = `${type} - ${selectedPlayerName}`;
    }
    const event = {
      id: `${matchId}-manual-${now}-${Math.random().toString(36).slice(2)}`,
      minute: Math.min(MATCH_MINUTE, Math.max(0, Math.floor(Number(minute)))),
      type,
      team,
      playerId: playerId ? Number(playerId) : null,
      playerName: selectedPlayerName,
      detail: eventDetail,
      occurred: true,
      x: team === 'home' ? 88 : 12,
      y: 50,
    };
    const events = parseEvents(match.events_json);
    if (type === 'Goal' || type === 'Own goal') {
      const pendingGoals = events.filter((item) =>
        ['Goal', 'Own goal'].includes(item.type) && !item.occurred);
      const projectedGoals = { home: Number(match.home_goals || 0), away: Number(match.away_goals || 0) };
      for (const pending of pendingGoals) projectedGoals[scoringTeam(pending)] += 1;
      projectedGoals[scoringTeam(event)] += 1;
      if (resultFromGoals(projectedGoals.home, projectedGoals.away) !== match.simulation_target) {
        const error = new Error('This goal conflicts with the configured simulation result.');
        error.status = 409;
        throw error;
      }
    }

    events.push(event);
    events.sort((left, right) => left.minute - right.minute);
    const state = {
      homeGoals: Number(match.home_goals) || 0,
      awayGoals: Number(match.away_goals) || 0,
      homeCorners: Number(match.home_corners) || 0,
      awayCorners: Number(match.away_corners) || 0,
      homePossession: Number(match.home_possession) || 50,
      awayPossession: Number(match.away_possession) || 50,
      scorers: match.scorer ? match.scorer.split(',').map((value) => value.trim()).filter(Boolean) : [],
    };
    applyEvent(state, event);

    await db.prepare(
      `UPDATE matches
       SET home_goals = ?, away_goals = ?, home_corners = ?, away_corners = ?,
           activity = ?, scorer = ?, events_json = ?,
           home_possession = ?, away_possession = ?, updated_at = ?
       WHERE id = ? AND tenant_id = ? AND status = 'live'`
    ).run(
      state.homeGoals,
      state.awayGoals,
      state.homeCorners,
      state.awayCorners,
      event.detail,
      state.scorers.join(', '),
      JSON.stringify(events),
      state.homePossession,
      state.awayPossession,
      now,
      matchId,
      tenantId
    );
    await db.prepare(
      `INSERT INTO match_events
        (tenant_id, match_id, minute, type, team, player_id, player_name, detail, occurred, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
    ).run(tenantId, matchId, event.minute, event.type, event.team, event.playerId, event.playerName, event.detail, now);
  });

  return db.prepare('SELECT * FROM matches WHERE id = ? AND tenant_id = ?').get(matchId, tenantId);
}

function toApiMatch(match, now = Date.now()) {
  const events = parseEvents(match.events_json);
  const startedAt = Number(match.simulation_started_at) || null;
  const durationMs = Number(match.simulation_duration_ms) || null;
  const elapsedMs = startedAt ? Math.max(0, now - startedAt) : 0;
  const remainingMs = match.status === 'live' && durationMs
    ? Math.max(0, durationMs - elapsedMs)
    : 0;
  const {
    events_json: _eventsJson,
    simulation_started_at: _startedAt,
    simulation_duration_ms: _durationMs,
    simulation_settled: _settled,
    ...publicMatch
  } = match;

  return {
    ...publicMatch,
    events,
    countdownMs: remainingMs,
    simulation: {
      startedAt,
      durationMs,
      remainingMs,
      homePossession: Number(match.home_possession) || 50,
      awayPossession: Number(match.away_possession) || 50,
      events,
    },
  };
}

module.exports = {
  startMatch,
  tickLiveMatches,
  addMatchEvent,
  toApiMatch,
  parseEvents,
  resultFromGoals,
  MATCH_MINUTE,
};
