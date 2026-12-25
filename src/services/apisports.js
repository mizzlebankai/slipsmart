const API_KEY = process.env.APIFOOTBALL_KEY || process.env.APISPORTS_KEY;
const BASE = 'https://v3.football.api-sports.io';
const CACHE_TTL = 60 * 1000;
const cache = new Map();
const db = require('../db');

async function apiGet(path, params) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { 'x-apisports-key': API_KEY } });
  if (!res.ok) throw new Error(`API-SPORTS responded ${res.status}`);
  const data = await res.json();
  if (data.errors && Object.keys(data.errors).length) {
    throw new Error(`API-SPORTS error: ${JSON.stringify(data.errors)}`);
  }
  return data.response;
}

function normalize(fixture) {
  return {
    id: fixture.fixture.id,
    league: fixture.league?.name || '',
    country: fixture.league?.country || '',
    home: fixture.teams?.home?.name || 'Home',
    away: fixture.teams?.away?.name || 'Away',
    homeLogo: fixture.teams?.home?.logo || '',
    awayLogo: fixture.teams?.away?.logo || '',
    homeScore: fixture.goals?.home,
    awayScore: fixture.goals?.away,
    status: fixture.fixture?.status?.short || '',
    minute: fixture.fixture?.status?.elapsed || null,
    kickoff: fixture.fixture?.date || null,
    venue: fixture.fixture?.venue?.name || '',
  };
}

function statNum(value) {
  if (value === null || value === undefined) return null;
  const n = parseFloat(String(value).replace('%', '').trim());
  return Number.isFinite(n) ? n : null;
}

function normalizeDetail(fixture, events, statsEntries, h2hFixtures) {
  const base = normalize(fixture);
  const homeId = fixture.teams?.home?.id;
  const awayId = fixture.teams?.away?.id;

  const eventsOut = (events || [])
    .map((e) => ({
      minute: e.time?.elapsed ?? null,
      extra: e.time?.extra ?? null,
      team: e.team?.id === awayId ? 'away' : 'home',
      type: e.type || '',
      detail: e.detail || '',
      player: e.player?.name || '',
    }))
    .sort((a, b) => (b.minute ?? 9999) - (a.minute ?? 9999));

  const homeStats = (statsEntries || []).find((s) => s.team?.id === homeId)?.statistics || [];
  const awayStats = (statsEntries || []).find((s) => s.team?.id === awayId)?.statistics || [];
  const statsOut = homeStats
    .map((s) => {
      const awayVal = awayStats.find((a) => a.type === s.type)?.value;
      return { name: s.type, home: statNum(s.value), away: statNum(awayVal), homeRaw: s.value ?? '—', awayRaw: awayVal ?? '—' };
    })
    .filter((s) => s.home !== null || s.away !== null);

  const h2hOut = (h2hFixtures || []).slice(0, 5).map((f) => ({
    date: f.fixture?.date || null,
    league: f.league?.name || '',
    home: f.teams?.home?.name || '',
    away: f.teams?.away?.name || '',
    homeScore: f.goals?.home,
    awayScore: f.goals?.away,
  }));

  return { ...base, events: eventsOut, stats: statsOut, h2h: h2hOut };
}

function demoDetail(id) {
  const all = [...DEMO.live, ...DEMO.today];
  const base = all.find((m) => m.id === Number(id));
  if (!base) {
    const err = new Error('Fixture not found.');
    err.status = 404;
    throw err;
  }
  const events = [];
  if (base.homeScore) {
    for (let i = 0; i < base.homeScore; i++) events.push({ minute: 12 + i * 22, extra: null, team: 'home', type: 'Goal', detail: 'Goal', player: 'Demo scorer' });
  }
  if (base.awayScore) {
    for (let i = 0; i < base.awayScore; i++) events.push({ minute: 20 + i * 25, extra: null, team: 'away', type: 'Goal', detail: 'Goal', player: 'Demo scorer' });
  }
  return { demo: true, ...base, events, stats: [], h2h: [] };
}

async function getFixtureDetail(id) {
  if (!API_KEY) return demoDetail(id);
  return cached('detail:' + id, async () => {
    const fixtures = await apiGet('/fixtures', { id });
    if (!fixtures.length) {
      const err = new Error('Fixture not found.');
      err.status = 404;
      throw err;
    }
    const fixture = fixtures[0];
    const h2hId = `${fixture.teams.home.id}-${fixture.teams.away.id}`;
    const [events, statsEntries, h2hFixtures] = await Promise.all([
      apiGet('/fixtures/events', { fixture: id }).catch(() => []),
      apiGet('/fixtures/statistics', { fixture: id }).catch(() => []),
      apiGet('/fixtures/headtohead', { h2h: h2hId, last: 5 }).catch(() => []),
    ]);
    return { demo: false, ...normalizeDetail(fixture, events, statsEntries, h2hFixtures) };
  }, 2 * 60 * 1000);
}

async function cached(key, fn, ttl = CACHE_TTL) {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = await fn();
  cache.set(key, { value, expires: Date.now() + ttl });
  return value;
}

const DEMO = {
  live: [
    { id: 9001, league: 'Premier League', country: 'England', home: 'Arsenal', away: 'Chelsea', homeLogo: 'https://media.api-sports.io/football/teams/42.png', awayLogo: 'https://media.api-sports.io/football/teams/49.png', homeScore: 2, awayScore: 1, status: '2H', minute: 67, kickoff: null, venue: 'Emirates Stadium' },
    { id: 9002, league: 'La Liga', country: 'Spain', home: 'Sevilla', away: 'Valencia', homeLogo: 'https://media.api-sports.io/football/teams/536.png', awayLogo: 'https://media.api-sports.io/football/teams/532.png', homeScore: 0, awayScore: 0, status: '1H', minute: 23, kickoff: null, venue: 'Ramón Sánchez-Pizjuán' },
    { id: 9003, league: 'Bundesliga', country: 'Germany', home: 'Dortmund', away: 'Leverkusen', homeLogo: 'https://media.api-sports.io/football/teams/165.png', awayLogo: 'https://media.api-sports.io/football/teams/168.png', homeScore: 1, awayScore: 2, status: '2H', minute: 74, kickoff: null, venue: 'Signal Iduna Park' },
  ],
  today: [
    { id: 9101, league: 'Premier League', country: 'England', home: 'Liverpool', away: 'Man City', homeLogo: 'https://media.api-sports.io/football/teams/40.png', awayLogo: 'https://media.api-sports.io/football/teams/50.png', homeScore: null, awayScore: null, status: 'NS', minute: null, kickoff: '2026-09-15T16:30:00Z', venue: 'Anfield' },
    { id: 9102, league: 'La Liga', country: 'Spain', home: 'Real Madrid', away: 'Atlético Madrid', homeLogo: 'https://media.api-sports.io/football/teams/541.png', awayLogo: 'https://media.api-sports.io/football/teams/530.png', homeScore: null, awayScore: null, status: 'NS', minute: null, kickoff: '2026-09-15T19:00:00Z', venue: 'Santiago Bernabéu' },
    { id: 9103, league: 'Serie A', country: 'Italy', home: 'Inter', away: 'Napoli', homeLogo: 'https://media.api-sports.io/football/teams/505.png', awayLogo: 'https://media.api-sports.io/football/teams/492.png', homeScore: null, awayScore: null, status: 'NS', minute: null, kickoff: '2026-09-15T18:45:00Z', venue: 'San Siro' },
    { id: 9104, league: 'Ligue 1', country: 'France', home: 'PSG', away: 'Marseille', homeLogo: 'https://media.api-sports.io/football/teams/85.png', awayLogo: 'https://media.api-sports.io/football/teams/81.png', homeScore: null, awayScore: null, status: 'NS', minute: null, kickoff: '2026-09-15T18:45:00Z', venue: 'Parc des Princes' },
    { id: 9105, league: 'Eredivisie', country: 'Netherlands', home: 'Ajax', away: 'Feyenoord', homeLogo: 'https://media.api-sports.io/football/teams/194.png', awayLogo: 'https://media.api-sports.io/football/teams/209.png', homeScore: null, awayScore: null, status: 'NS', minute: null, kickoff: '2026-09-15T19:00:00Z', venue: 'Johan Cruyff Arena' },
    { id: 9106, league: 'Premier League', country: 'England', home: 'Newcastle', away: 'Aston Villa', homeLogo: 'https://media.api-sports.io/football/teams/34.png', awayLogo: 'https://media.api-sports.io/football/teams/66.png', homeScore: null, awayScore: null, status: 'NS', minute: null, kickoff: '2026-09-15T19:30:00Z', venue: "St James' Park" },
  ],
};

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function getLiveFixtures(force = false) {
  if (!API_KEY) return { demo: true, updatedAt: new Date().toISOString(), matches: DEMO.live };
  const matches = force ? await apiGet('/fixtures', { live: 'all' }) : await cached('live', () => apiGet('/fixtures', { live: 'all' }));
  return { demo: false, source: 'API-Sports', updatedAt: new Date().toISOString(), matches: matches.map(normalize) };
}

async function getTodayFixtures(force = false) {
  if (!API_KEY) return { demo: true, updatedAt: new Date().toISOString(), matches: DEMO.today };
  const matches = force ? await apiGet('/fixtures', { date: todayStr() }) : await cached('today', () => apiGet('/fixtures', { date: todayStr() }));
  return { demo: false, source: 'API-Sports', updatedAt: new Date().toISOString(), matches: matches.map(normalize) };
}

const DEMO_LEAGUES = [
  {
    id: 'eng-1',
    name: 'Premier League',
    country: 'England',
    logo: '',
    api_id: '39',
    teams: [
      { id: 'eng-1-t1', name: 'Arsenal', shortName: 'ARS', logo: 'https://media.api-sports.io/football/teams/42.png', api_id: '42', players: [
        { id: 'eng-1-t1-p1', name: 'Bukayo Saka', position: 'RW', jerseyNumber: '7', api_id: '2710' },
        { id: 'eng-1-t1-p2', name: 'Martin Ødegaard', position: 'CM', jerseyNumber: '8', api_id: '19010' },
        { id: 'eng-1-t1-p3', name: 'Gabriel Martinelli', position: 'LW', jerseyNumber: '11', api_id: '24439' },
        { id: 'eng-1-t1-p4', name: 'Declan Rice', position: 'CM', jerseyNumber: '41', api_id: '16159' },
        { id: 'eng-1-t1-p5', name: 'William Saliba', position: 'CB', jerseyNumber: '2', api_id: '24558' },
      ] },
      { id: 'eng-1-t2', name: 'Chelsea', shortName: 'CHE', logo: 'https://media.api-sports.io/football/teams/49.png', api_id: '49', players: [
        { id: 'eng-1-t2-p1', name: 'Cole Palmer', position: 'AM', jerseyNumber: '20', api_id: '33794' },
        { id: 'eng-1-t2-p2', name: 'Enzo Fernández', position: 'CM', jerseyNumber: '5', api_id: '29593' },
        { id: 'eng-1-t2-p3', name: 'Nicolas Jackson', position: 'ST', jerseyNumber: '15', api_id: '35432' },
        { id: 'eng-1-t2-p4', name: 'Moises Caicedo', position: 'CM', jerseyNumber: '25', api_id: '31246' },
        { id: 'eng-1-t2-p5', name: 'Reece James', position: 'RB', jerseyNumber: '24', api_id: '27775' },
      ] },
      { id: 'eng-1-t3', name: 'Liverpool', shortName: 'LIV', logo: 'https://media.api-sports.io/football/teams/40.png', api_id: '40', players: [
        { id: 'eng-1-t3-p1', name: 'Mohamed Salah', position: 'RW', jerseyNumber: '11', api_id: '18148' },
        { id: 'eng-1-t3-p2', name: 'Virgil van Dijk', position: 'CB', jerseyNumber: '4', api_id: '18149' },
        { id: 'eng-1-t3-p3', name: 'Darwin Núñez', position: 'ST', jerseyNumber: '9', api_id: '28266' },
        { id: 'eng-1-t3-p4', name: 'Alexis Mac Allister', position: 'CM', jerseyNumber: '10', api_id: '27271' },
        { id: 'eng-1-t3-p5', name: 'Curtis Jones', position: 'CM', jerseyNumber: '17', api_id: '32092' },
      ] },
    ],
  },
  {
    id: 'esp-1',
    name: 'La Liga',
    country: 'Spain',
    logo: '',
    api_id: '140',
    teams: [
      { id: 'esp-1-t1', name: 'Real Madrid', shortName: 'RMA', logo: 'https://media.api-sports.io/football/teams/541.png', api_id: '541', players: [
        { id: 'esp-1-t1-p1', name: 'Kylian Mbappé', position: 'ST', jerseyNumber: '9', api_id: '18147' },
        { id: 'esp-1-t1-p2', name: 'Vinícius Júnior', position: 'LW', jerseyNumber: '7', api_id: '30111' },
        { id: 'esp-1-t1-p3', name: 'Jude Bellingham', position: 'CM', jerseyNumber: '5', api_id: '33265' },
        { id: 'esp-1-t1-p4', name: 'Federico Valverde', position: 'CM', jerseyNumber: '15', api_id: '27492' },
        { id: 'esp-1-t1-p5', name: 'Antonio Rüdiger', position: 'CB', jerseyNumber: '22', api_id: '2630' },
      ] },
      { id: 'esp-1-t2', name: 'Barcelona', shortName: 'BAR', logo: 'https://media.api-sports.io/football/teams/529.png', api_id: '529', players: [
        { id: 'esp-1-t2-p1', name: 'Robert Lewandowski', position: 'ST', jerseyNumber: '9', api_id: '910' },
        { id: 'esp-1-t2-p2', name: 'Lamine Yamal', position: 'RW', jerseyNumber: '19', api_id: '596284' },
        { id: 'esp-1-t2-p3', name: 'Raphinha', position: 'RW', jerseyNumber: '11', api_id: '30109' },
        { id: 'esp-1-t2-p4', name: 'Pedri', position: 'CM', jerseyNumber: '8', api_id: '466082' },
        { id: 'esp-1-t2-p5', name: 'Jules Koundé', position: 'CB', jerseyNumber: '23', api_id: '33791' },
      ] },
      { id: 'esp-1-t3', name: 'Atlético Madrid', shortName: 'ATM', logo: 'https://media.api-sports.io/football/teams/530.png', api_id: '530', players: [
        { id: 'esp-1-t3-p1', name: 'Antoine Griezmann', position: 'AM', jerseyNumber: '7', api_id: '1615' },
        { id: 'esp-1-t3-p2', name: 'Álvaro Morata', position: 'ST', jerseyNumber: '19', api_id: '802' },
        { id: 'esp-1-t3-p3', name: 'Marcos Llorente', position: 'CM', jerseyNumber: '14', api_id: '19690' },
        { id: 'esp-1-t3-p4', name: 'José Giménez', position: 'CB', jerseyNumber: '2', api_id: '18805' },
        { id: 'esp-1-t3-p5', name: 'Jan Oblak', position: 'GK', jerseyNumber: '13', api_id: '21606' },
      ] },
    ],
  },
  {
    id: 'ger-1',
    name: 'Bundesliga',
    country: 'Germany',
    logo: '',
    api_id: '78',
    teams: [
      { id: 'ger-1-t1', name: 'Bayern Munich', shortName: 'BAY', logo: 'https://media.api-sports.io/football/teams/157.png', api_id: '157', players: [
        { id: 'ger-1-t1-p1', name: 'Harry Kane', position: 'ST', jerseyNumber: '9', api_id: '210' },
        { id: 'ger-1-t1-p2', name: 'Jamal Musiala', position: 'AM', jerseyNumber: '42', api_id: '456148' },
        { id: 'ger-1-t1-p3', name: 'Leroy Sané', position: 'RW', jerseyNumber: '10', api_id: '4954' },
        { id: 'ger-1-t1-p4', name: 'Joshua Kimmich', position: 'CM', jerseyNumber: '6', api_id: '5709' },
        { id: 'ger-1-t1-p5', name: 'Manuel Neuer', position: 'GK', jerseyNumber: '1', api_id: '1064' },
      ] },
      { id: 'ger-1-t2', name: 'Borussia Dortmund', shortName: 'DOR', logo: 'https://media.api-sports.io/football/teams/165.png', api_id: '165', players: [
        { id: 'ger-1-t2-p1', name: 'Serhou Guirassy', position: 'ST', jerseyNumber: '9', api_id: '10651' },
        { id: 'ger-1-t2-p2', name: 'Jamie Bynoe-Gittens', position: 'LW', jerseyNumber: '7', api_id: '718724' },
        { id: 'ger-1-t2-p3', name: 'Julian Brandt', position: 'AM', jerseyNumber: '19', api_id: '5524' },
        { id: 'ger-1-t2-p4', name: 'Marcel Sabitzer', position: 'CM', jerseyNumber: '28', api_id: '15173' },
        { id: 'ger-1-t2-p5', name: 'Gregor Kobel', position: 'GK', jerseyNumber: '1', api_id: '44622' },
      ] },
      { id: 'ger-1-t3', name: 'Bayer Leverkusen', shortName: 'LEV', logo: 'https://media.api-sports.io/football/teams/168.png', api_id: '168', players: [
        { id: 'ger-1-t3-p1', name: 'Victor Boniface', position: 'ST', jerseyNumber: '17', api_id: '378618' },
        { id: 'ger-1-t3-p2', name: 'Florian Wirtz', position: 'AM', jerseyNumber: '10', api_id: '731393' },
        { id: 'ger-1-t3-p3', name: 'Granit Xhaka', position: 'CM', jerseyNumber: '8', api_id: '8310' },
        { id: 'ger-1-t3-p4', name: 'Jonathan Tah', position: 'CB', jerseyNumber: '4', api_id: '7344' },
        { id: 'ger-1-t3-p5', name: 'Matej Kovar', position: 'GK', jerseyNumber: '1', api_id: '680335' },
      ] },
    ],
  },
];

function leagueKey() {
  return new Date().getFullYear();
}

async function cachedLeagues(fn) {
  const key = 'demo:leagues';
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = await fn();
  cache.set(key, { value, expires: Date.now() + 5 * 60 * 1000 });
  return value;
}

async function getLeagues() {
  if (!API_KEY) {
    return cachedLeagues(async () => ({
      demo: true,
      source: 'Demo',
      leagues: DEMO_LEAGUES.map((l) => ({ id: l.id, name: l.name, country: l.country, logo: l.logo, api_id: l.api_id })),
    }));
  }
  try {
    return cachedLeagues(async () => {
      const raw = await apiGet('/leagues', {});
      const leagues = Array.isArray(raw) ? raw : [];
      return {
        demo: false,
        source: 'API-Sports',
        leagues: leagues.map((l) => {
          const league = l && l.league ? l.league : {};
          return {
            id: String(league.id || ''),
            name: league.name || '',
            country: league.country || '',
            logo: league.logo || '',
            api_id: String(league.id || ''),
          };
        }),
      };
    });
  } catch (error) {
    return cachedLeagues(async () => ({
      demo: true,
      source: 'Demo (API unavailable)',
      leagues: DEMO_LEAGUES.map((l) => ({ id: l.id, name: l.name, country: l.country, logo: l.logo, api_id: l.api_id })),
    }));
  }
}

async function getTeamsFromDb({ leagueId }) {
  const tenant = await db.getTenantBySlug('default');
  if (!tenant) return [];
  const leagueRow = await db.prepare(
    'SELECT id FROM leagues WHERE tenant_id = ? AND api_id = ? ORDER BY id DESC LIMIT 1'
  ).get(tenant.id, leagueId);
  if (!leagueRow) return [];
  const rows = await db.prepare(
    `SELECT name, short_name AS shortName, country, logo, api_id, id
     FROM teams WHERE tenant_id = ? AND league_id = ? AND active = 1`
  ).all(tenant.id, leagueRow.id);
  return rows.map((r) => ({
    id: String(r.id || ''),
    name: r.name || '',
    shortName: r.shortName || r.name || '',
    country: r.country || '',
    logo: r.logo || '',
    api_id: r.api_id || String(r.id || ''),
  }));
}

async function getTeams({ leagueId }) {
  if (!API_KEY) {
    const league = DEMO_LEAGUES.find((l) => l.id === leagueId || l.api_id === leagueId);
    if (!league) {
      const err = new Error('League not found.'); err.status = 404; throw err;
    }
    return {
      demo: true,
      source: 'Demo',
      league: { id: league.id, name: league.name, country: league.country },
      teams: league.teams.map((t) => ({ id: t.id, name: t.name, shortName: t.shortName, logo: t.logo, api_id: t.api_id })),
    };
  }
  try {
    const rawTeams = await cached(`teams:${leagueId}`, async () => {
      return apiGet('/teams', { league: leagueId });
    }, 5 * 60 * 1000);
    const teams = Array.isArray(rawTeams) ? rawTeams : [];
    if (teams.length) {
      const league = { name: teams[0].league?.name || '', country: teams[0].league?.country || '' };
      return {
        demo: false,
        source: 'API-Sports',
        league,
        teams: teams.map((t) => {
          const team = t && t.team ? t.team : {};
          return {
            id: String(team.id || ''),
            name: team.name || '',
            shortName: team.name || '',
            logo: team.logo || '',
            api_id: String(team.id || ''),
          };
        }),
      };
    }
    // API returned no teams — fall back to seeded DB teams
    const dbTeams = await getTeamsFromDb({ leagueId });
    if (dbTeams.length) {
      const tenant = await db.getTenantBySlug('default');
      const leagueRow = await db.prepare(
        'SELECT name, country FROM leagues WHERE tenant_id = ? AND api_id = ? ORDER BY id DESC LIMIT 1'
      ).get(tenant.id, leagueId);
      return {
        demo: false,
        source: 'Database (seeded)',
        league: { id: leagueId, name: leagueRow?.name || '', country: leagueRow?.country || '' },
        teams: dbTeams,
      };
    }
    const demoLeague = DEMO_LEAGUES.find((l) => l.api_id === leagueId || l.id === leagueId);
    if (demoLeague) {
      return {
        demo: true,
        source: 'Demo (API returned no teams)',
        league: { id: demoLeague.id, name: demoLeague.name, country: demoLeague.country },
        teams: demoLeague.teams.map((t) => ({ id: t.id, name: t.name, shortName: t.shortName, logo: t.logo, api_id: t.api_id })),
      };
    }
    return { demo: false, source: 'API-Sports', league: {}, teams: [] };
  } catch (error) {
    const dbTeams = await getTeamsFromDb({ leagueId });
    if (dbTeams.length) {
      const tenant = await db.getTenantBySlug('default');
      const leagueRow = await db.prepare(
        'SELECT name, country FROM leagues WHERE tenant_id = ? AND api_id = ? ORDER BY id DESC LIMIT 1'
      ).get(tenant.id, leagueId);
      return {
        demo: false,
        source: 'Database (seeded)',
        league: { id: leagueId, name: leagueRow?.name || '', country: leagueRow?.country || '' },
        teams: dbTeams,
      };
    }
    const demoLeague = DEMO_LEAGUES.find((l) => l.api_id === leagueId || l.id === leagueId);
    if (demoLeague) {
      return {
        demo: true,
        source: 'Demo (API unavailable)',
        league: { id: demoLeague.id, name: demoLeague.name, country: demoLeague.country },
        teams: demoLeague.teams.map((t) => ({ id: t.id, name: t.name, shortName: t.shortName, logo: t.logo, api_id: t.api_id })),
      };
    }
    return { demo: false, source: 'API-Sports', league: {}, teams: [] };
  }
}

async function getPlayersFromDb({ teamId }) {
  const tenant = await db.getTenantBySlug('default');
  if (!tenant) return { team: null, players: [] };
  const team = await db.prepare(
    'SELECT id, name, logo FROM teams WHERE tenant_id = ? AND api_id = ? AND active = 1'
  ).get(tenant.id, teamId);
  if (!team) return { team: null, players: [] };
  const rows = await db.prepare(
    `SELECT name, position, jersey_number AS jerseyNumber, api_id, id
     FROM players WHERE tenant_id = ? AND team_id = ? AND active = 1`
  ).all(tenant.id, team.id);
  return {
    team: { id: String(team.id), name: team.name || '', logo: team.logo || '' },
    players: rows.map((r) => ({
      id: String(r.id || ''),
      name: r.name || '',
      position: r.position || '',
      jerseyNumber: r.jerseyNumber || '',
      api_id: r.api_id || String(r.id || ''),
    })),
  };
}

async function getSquad({ teamId }) {
  if (!API_KEY) {
    for (const league of DEMO_LEAGUES) {
      const team = league.teams.find((t) => t.id === teamId || t.api_id === teamId);
      if (team) {
        return {
          demo: true,
          source: 'Demo',
          team: { id: team.id, name: team.name, logo: team.logo },
          players: team.players.map((p) => ({ id: p.id, name: p.name, position: p.position, jerseyNumber: p.jerseyNumber, api_id: p.api_id })),
        };
      }
    }
    const err = new Error('Team not found.'); err.status = 404; throw err;
  }
  try {
    const squad = await cached(`squad:${teamId}`, async () => apiGet('/players/squads', { team: teamId }), 5 * 60 * 1000);
    const players = (squad.length && squad[0].players) || [];
    const validPlayers = players.filter((p) => p.player && p.player.name);
    if (validPlayers.length) {
      return {
        demo: false,
        source: 'API-Sports',
        team: { id: teamId, name: validPlayers[0].player?.team?.name || '', logo: '' },
        players: validPlayers.map((p) => ({
          id: String(p.player?.id || ''),
          name: p.player?.name || '',
          position: p.player?.position || '',
          jerseyNumber: String(p.player?.number || ''),
          api_id: String(p.player?.id || ''),
        })),
      };
    }
    // API returned no players — fall back to seeded DB players
    const dbSquad = await getPlayersFromDb({ teamId });
    if (dbSquad.team && dbSquad.players.length) {
      return {
        demo: false,
        source: 'Database (seeded)',
        team: dbSquad.team,
        players: dbSquad.players,
      };
    }
    for (const league of DEMO_LEAGUES) {
      const team = league.teams.find((t) => t.id === teamId || t.api_id === teamId);
      if (team) {
        return {
          demo: true,
          source: 'Demo (API returned no players)',
          team: { id: team.id, name: team.name, logo: team.logo },
          players: team.players.map((p) => ({ id: p.id, name: p.name, position: p.position, jerseyNumber: p.jerseyNumber, api_id: p.api_id })),
        };
      }
    }
    return { demo: false, source: 'API-Sports', team: { id: teamId, name: '', logo: '' }, players: [] };
  } catch (error) {
    const dbSquad = await getPlayersFromDb({ teamId });
    if (dbSquad.team) {
      return {
        demo: false,
        source: 'Database (seeded)',
        team: dbSquad.team,
        players: dbSquad.players,
      };
    }
    for (const league of DEMO_LEAGUES) {
      const team = league.teams.find((t) => t.id === teamId || t.api_id === teamId);
      if (team) {
        return {
          demo: true,
          source: 'Demo (API unavailable)',
          team: { id: team.id, name: team.name, logo: team.logo },
          players: team.players.map((p) => ({ id: p.id, name: p.name, position: p.position, jerseyNumber: p.jerseyNumber, api_id: p.api_id })),
        };
      }
    }
    return { demo: false, source: 'API-Sports', team: { id: teamId, name: '', logo: '' }, players: [] };
  }
}

async function populateTeamsFromFixtures({ leagueId, season = new Date().getFullYear() }) {
  if (!API_KEY) {
    const demoLeague = DEMO_LEAGUES.find((l) => l.api_id === leagueId || l.id === leagueId);
    if (!demoLeague) {
      const err = new Error('League not found.'); err.status = 404; throw err;
    }
    return {
      demo: true,
      source: 'Demo',
      league: { id: demoLeague.id, name: demoLeague.name, country: demoLeague.country },
      teams: demoLeague.teams.map((t) => ({ id: t.id, name: t.name, shortName: t.shortName, logo: t.logo, api_id: t.api_id })),
    };
  }
  try {
    const fixtures = await cached(`fixtures:${leagueId}:${season}`, async () => {
      return apiGet('/fixtures', { league: leagueId, season });
    }, 5 * 60 * 1000);
    const list = Array.isArray(fixtures) ? fixtures : [];
    const seen = new Map();
    for (const f of list) {
      const home = f?.teams?.home;
      const away = f?.teams?.away;
      for (const team of [home, away]) {
        if (!team || !team.id || seen.has(String(team.id))) continue;
        seen.set(String(team.id), {
          id: String(team.id),
          name: team.name || '',
          shortName: team.name || '',
          logo: team.logo || '',
          api_id: String(team.id),
        });
      }
    }
    const leagueName = list.length && list[0]?.league?.name ? list[0].league.name : '';
    const leagueCountry = list.length && list[0]?.league?.country ? list[0].league.country : '';
    return {
      demo: false,
      source: 'API-Sports',
      league: { id: leagueId, name: leagueName, country: leagueCountry },
      teams: [...seen.values()],
    };
  } catch (error) {
    const demoLeague = DEMO_LEAGUES.find((l) => l.api_id === leagueId || l.id === leagueId);
    if (demoLeague) {
      return {
        demo: true,
        source: 'Demo (API unavailable)',
        league: { id: demoLeague.id, name: demoLeague.name, country: demoLeague.country },
        teams: demoLeague.teams.map((t) => ({ id: t.id, name: t.name, shortName: t.shortName, logo: t.logo, api_id: t.api_id })),
      };
    }
    return { demo: false, source: 'API-Sports', league: {}, teams: [] };
  }
}

module.exports = {
  getLiveFixtures,
  getTodayFixtures,
  getFixtureDetail,
  getLeagues,
  getTeams,
  getSquad,
  populateTeamsFromFixtures,
};
