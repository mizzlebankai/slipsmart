const db = require('../db');
const {
  getDailyLimit,
  getUsage,
  incrementUsage,
  isProviderAvailable,
  recordError,
} = require('./providerUsage');

const API_FOOTBALL_BASE = 'https://v3.football.api-sports.io';
const FOOTBALL_DATA_BASE = 'https://api.football-data.org/v4';
const CACHE_TTL_MS = 60 * 1000;
const cache = new Map();

function getApiFootballKey() {
  return process.env.APIFOOTBALL_KEY || process.env.APISPORTS_KEY;
}

function getFootballDataKey() {
  return process.env.FOOTBALL_DATA_KEY || process.env.FOOTBALL_DATA_API_KEY;
}

function detectQuotaError(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.code);
  const nestedMessage = typeof error?.error === 'string'
    ? error.error
    : error?.error?.message;
  const message = String(error?.message || nestedMessage || error || '');
  return status === 429 || error?.status === 'RESOURCE_EXHAUSTED'
    || /quota|rate[\s-]?limit|capacity/i.test(message);
}

function normalizeMatch(raw, source) {
  if (source === 'api_football') {
    return {
      id: raw.fixture?.id,
      home: raw.teams?.home?.name || 'Home',
      away: raw.teams?.away?.name || 'Away',
      homeScore: raw.goals?.home ?? null,
      awayScore: raw.goals?.away ?? null,
      status: raw.fixture?.status?.short || '',
      kickoff: raw.fixture?.date || null,
      league: raw.league?.name || '',
      source,
    };
  }

  if (source === 'football_data') {
    const status = raw.status === 'IN_PLAY'
      ? 'LIVE'
      : raw.status === 'PAUSED'
        ? 'HT'
        : raw.status || '';
    return {
      id: raw.id,
      home: raw.homeTeam?.name || 'Home',
      away: raw.awayTeam?.name || 'Away',
      homeScore: raw.score?.fullTime?.home ?? raw.score?.halfTime?.home ?? null,
      awayScore: raw.score?.fullTime?.away ?? raw.score?.halfTime?.away ?? null,
      status,
      kickoff: raw.utcDate || null,
      league: raw.competition?.name || '',
      source,
    };
  }

  throw new TypeError(`Unsupported football data source: ${source}`);
}

function buildUrl(base, path, params) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
    throw new TypeError('Football API path must start with "/".');
  }
  const baseUrl = new URL(base);
  const url = new URL(`${base}${path}`);
  const basePath = baseUrl.pathname.replace(/\/$/, '');
  if (url.origin !== baseUrl.origin
    || (basePath && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`))) {
    throw new TypeError('Football API path must be relative to its provider.');
  }
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  return url;
}

function httpError(provider, response) {
  const error = new Error(`${provider} responded with HTTP ${response.status}.`);
  error.status = response.status;
  return error;
}

async function callApiFootball(path, params = {}) {
  const apiKey = getApiFootballKey();
  if (!apiKey) {
    const error = new Error('API-Football is not configured.');
    error.status = 503;
    throw error;
  }
  const response = await fetch(buildUrl(API_FOOTBALL_BASE, path, params), {
    headers: { 'x-apisports-key': apiKey },
  });
  if (!response.ok) throw httpError('API-Football', response);
  const data = await response.json();
  if (data.errors && Object.keys(data.errors).length > 0) {
    const error = new Error(`API-Football error: ${JSON.stringify(data.errors)}`);
    if (detectQuotaError(error)) error.status = 429;
    throw error;
  }
  return data.response || [];
}

async function callFootballData(path, params = {}) {
  const apiKey = getFootballDataKey();
  if (!apiKey) {
    const error = new Error('Football-Data.org is not configured.');
    error.status = 503;
    throw error;
  }
  const response = await fetch(buildUrl(FOOTBALL_DATA_BASE, path, params), {
    headers: { 'X-Auth-Token': apiKey },
  });
  if (!response.ok) throw httpError('Football-Data.org', response);
  return response.json();
}

async function exhaustProvider(provider, tenantId) {
  const dailyLimit = await getDailyLimit(provider);
  if (dailyLimit === null) return;
  const date = new Date().toISOString().slice(0, 10);
  for (const [scope, scopedTenantId] of [['global', null], ['tenant', tenantId]]) {
    const usage = await getUsage(provider, scope, scopedTenantId, date);
    await db.prepare(
      `UPDATE provider_usage
       SET request_count = CASE WHEN request_count < ? THEN ? ELSE request_count END
       WHERE id = ?`
    ).run(dailyLimit, dailyLimit, usage.id);
  }
}

async function fetchCatalog(provider, tenantId, fetcher) {
  const configured = provider === 'api_football' ? getApiFootballKey() : getFootballDataKey();
  if (!configured
    || !(await isProviderAvailable(provider, 'global', null))
    || !(await isProviderAvailable(provider, 'tenant', tenantId))) {
    return null;
  }

  try {
    const value = await fetcher();
    await incrementUsage(provider, 'global', null);
    await incrementUsage(provider, 'tenant', tenantId);
    return { provider, value };
  } catch (error) {
    await recordError(provider, 'global', null, error);
    await recordError(provider, 'tenant', tenantId, error);
    if (detectQuotaError(error)) await exhaustProvider(provider, tenantId);
    return { provider, error };
  }
}

function normalizeLeague(raw, provider) {
  if (provider === 'api_football') {
    const league = raw?.league || {};
    const seasons = Array.isArray(raw?.seasons) ? raw.seasons : [];
    const currentSeason = seasons.find((item) => item.current);
    const latestSeason = seasons.reduce((latest, item) => {
      const year = Number(item?.year);
      return Number.isSafeInteger(year) && year > latest ? year : latest;
    }, 0);
    if (!league.id || !league.name) return null;
    return {
      providerId: String(league.id),
      name: league.name,
      country: (typeof raw?.country === 'string' ? raw.country : raw?.country?.name)
        || (typeof league.country === 'string' ? league.country : ''),
      logo: league.logo || '',
      season: Number(currentSeason?.year) || latestSeason || new Date().getFullYear(),
    };
  }

  const competition = raw?.competition || raw;
  if (!competition?.id || !competition?.name) return null;
  return {
    providerId: String(competition.code || competition.id),
    name: competition.name,
    country: raw?.area?.name || competition.area?.name || '',
    logo: competition.emblem || '',
    season: Number(competition.currentSeason?.startDate?.slice(0, 4)) || new Date().getFullYear(),
  };
}

function normalizeTeam(raw, provider, country = '') {
  if (provider === 'api_football') {
    const team = raw?.team || raw;
    if (!team?.id || !team?.name) return null;
    return {
      providerId: String(team.id),
      name: team.name,
      shortName: team.code || team.name,
      country: team.country || country,
      logo: team.logo || '',
    };
  }

  const team = raw?.team || raw;
  if (!team?.id || !team?.name) return null;
  return {
    providerId: String(team.id),
    name: team.name,
    shortName: team.shortName || team.tla || team.name,
    country: team.area?.name || country,
    logo: team.crest || '',
  };
}

function normalizePlayer(raw, provider) {
  const player = raw?.player || raw;
  if (!player?.id || !player?.name) return null;
  return {
    providerId: String(player.id),
    name: player.name,
    position: player.position || '',
    jerseyNumber: String(player.number ?? player.shirtNumber ?? ''),
  };
}

async function fetchLeaguesFrom(provider) {
  if (provider === 'api_football') {
    const raw = await callApiFootball('/leagues', { current: 'true' });
    return (raw || []).map((item) => normalizeLeague(item, provider)).filter(Boolean);
  }
  const data = await callFootballData('/competitions');
  return (data.competitions || []).map((item) => normalizeLeague(item, provider)).filter(Boolean);
}

async function fetchTeamsFrom(provider, providerId, season, country) {
  if (provider === 'api_football') {
    const raw = await callApiFootball('/teams', { league: providerId, season });
    return (raw || []).map((item) => normalizeTeam(item, provider, country)).filter(Boolean);
  }
  const data = await callFootballData(`/competitions/${encodeURIComponent(providerId)}/teams`,
    season ? { season } : {});
  return (data.teams || []).map((item) => normalizeTeam(item, provider, country)).filter(Boolean);
}

function normalizedName(value) {
  return String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function sameCompetition(left, right) {
  const leftName = normalizedName(left);
  const rightName = normalizedName(right);
  if (leftName === rightName) return true;
  const equivalentNames = [
    ['la liga', 'primera division'],
    ['ligue 1', 'ligue 1 uber eats'],
    ['bundesliga', 'bundesliga 1'],
  ];
  return equivalentNames.some((names) => names.includes(leftName) && names.includes(rightName));
}

async function getLeagues({ tenantId, force = false } = {}) {
  if (!Number.isSafeInteger(tenantId) || tenantId <= 0) {
    throw new TypeError('A positive integer tenant ID is required.');
  }
  const cacheKey = `${tenantId}:catalog:leagues`;
  const cached = cache.get(cacheKey);
  if (!force && cached && Date.now() - cached.timestamp < 5 * 60 * 1000) return cached.value;

  const attempts = [];
  for (const provider of ['api_football', 'football_data']) {
    const result = await fetchCatalog(provider, tenantId, () => fetchLeaguesFrom(provider));
    if (!result) continue;
    if (result.error) {
      attempts.push(result.error);
      continue;
    }
    if (result.value.length) {
      const value = {
        demo: false,
        source: provider,
        leagues: result.value.map((league) => ({ ...league, provider })),
      };
      cache.set(cacheKey, { timestamp: Date.now(), value });
      return value;
    }
  }

  const error = new Error(attempts.length
    ? `Football league providers failed: ${attempts.map((item) => item.message).join('; ')}`
    : 'No football league provider is configured or available.');
  error.status = 503;
  throw error;
}

async function getTeams({ tenantId, provider, providerId, leagueName, country = '', season, force = false }) {
  if (!Number.isSafeInteger(tenantId) || tenantId <= 0) {
    throw new TypeError('A positive integer tenant ID is required.');
  }
  if (!['api_football', 'football_data'].includes(provider) || !providerId) {
    throw new TypeError('A supported provider and provider league ID are required.');
  }

  const cacheKey = `${tenantId}:catalog:teams:${provider}:${providerId}:${season || ''}`;
  const cached = cache.get(cacheKey);
  if (!force && cached && Date.now() - cached.timestamp < 5 * 60 * 1000) return cached.value;

  const attempts = [];
  const primary = await fetchCatalog(provider, tenantId,
    () => fetchTeamsFrom(provider, providerId, season, country));
  if (primary?.error) attempts.push(primary.error);
  if (primary?.value?.length) {
    const value = { demo: false, source: provider, teams: primary.value };
    cache.set(cacheKey, { timestamp: Date.now(), value });
    return value;
  }

  const fallbackProvider = provider === 'api_football' ? 'football_data' : 'api_football';
  const fallbackLeagues = await fetchCatalog(fallbackProvider, tenantId,
    () => fetchLeaguesFrom(fallbackProvider));
  if (fallbackLeagues?.error) attempts.push(fallbackLeagues.error);
  const matchingLeague = fallbackLeagues?.value?.find((league) =>
    sameCompetition(league.name, leagueName)
      && (!country || !league.country || normalizedName(league.country) === normalizedName(country)));
  if (matchingLeague) {
    const fallbackTeams = await fetchCatalog(fallbackProvider, tenantId,
      () => fetchTeamsFrom(fallbackProvider, matchingLeague.providerId, matchingLeague.season, country));
    if (fallbackTeams?.error) attempts.push(fallbackTeams.error);
    if (fallbackTeams?.value?.length) {
      const value = {
        demo: false,
        source: fallbackProvider,
        teams: fallbackTeams.value,
      };
      cache.set(cacheKey, { timestamp: Date.now(), value });
      return value;
    }
  }

  const error = new Error(attempts.length
    ? `Football team providers failed: ${attempts.map((item) => item.message).join('; ')}`
    : `No team data is available for ${leagueName || providerId}.`);
  error.status = 503;
  throw error;
}

async function getSquad({
  tenantId,
  provider,
  providerId,
  teamName,
  leagueName,
  country = '',
  force = false,
}) {
  if (!Number.isSafeInteger(tenantId) || tenantId <= 0) {
    throw new TypeError('A positive integer tenant ID is required.');
  }
  if (!['api_football', 'football_data'].includes(provider) || !providerId) {
    throw new TypeError('A supported provider and provider team ID are required.');
  }
  const cacheKey = `${tenantId}:catalog:squad:${provider}:${providerId}`;
  const cached = cache.get(cacheKey);
  if (!force && cached && Date.now() - cached.timestamp < 5 * 60 * 1000) return cached.value;

  const result = await fetchCatalog(provider, tenantId, async () => {
    if (provider === 'api_football') {
      const raw = await callApiFootball('/players/squads', { team: providerId });
      return raw?.[0]?.players || [];
    }
    const data = await callFootballData(`/teams/${encodeURIComponent(providerId)}`);
    return data.squad || [];
  });
  const attempts = [];
  if (result?.error) attempts.push(result.error);
  let players = (result?.value || []).map((player) => normalizePlayer(player, provider)).filter(Boolean);
  let source = provider;
  if (!players.length) {
    const fallbackProvider = provider === 'api_football' ? 'football_data' : 'api_football';
    const fallbackLeagues = await fetchCatalog(fallbackProvider, tenantId,
      () => fetchLeaguesFrom(fallbackProvider));
    if (fallbackLeagues?.error) attempts.push(fallbackLeagues.error);
    const matchingLeague = fallbackLeagues?.value?.find((league) =>
      sameCompetition(league.name, leagueName)
        && (!country || !league.country || normalizedName(league.country) === normalizedName(country)));
    if (matchingLeague) {
      const fallbackTeams = await fetchCatalog(fallbackProvider, tenantId,
        () => fetchTeamsFrom(fallbackProvider, matchingLeague.providerId, matchingLeague.season, country));
      if (fallbackTeams?.error) attempts.push(fallbackTeams.error);
      const matchingTeam = fallbackTeams?.value?.find((team) =>
        normalizedName(team.name) === normalizedName(teamName));
      if (matchingTeam) {
        const fallbackSquad = await fetchCatalog(fallbackProvider, tenantId, async () => {
          if (fallbackProvider === 'api_football') {
            const raw = await callApiFootball('/players/squads', { team: matchingTeam.providerId });
            return raw?.[0]?.players || [];
          }
          const data = await callFootballData(`/teams/${encodeURIComponent(matchingTeam.providerId)}`);
          return data.squad || [];
        });
        if (fallbackSquad?.error) attempts.push(fallbackSquad.error);
        if (fallbackSquad?.value) {
          players = fallbackSquad.value.map((player) => normalizePlayer(player, fallbackProvider)).filter(Boolean);
          source = fallbackProvider;
        }
      }
    }
  }
  if (!players.length && attempts.length) throw attempts[attempts.length - 1];
  const value = { demo: false, source, players };
  cache.set(cacheKey, { timestamp: Date.now(), value });
  return value;
}

async function fetchLiveMatches(tenantId) {
  const providers = [
    {
      name: 'api_football',
      configured: getApiFootballKey,
      fetchLive: async () => (await callApiFootball('/fixtures', { live: 'all' }))
        .map((match) => normalizeMatch(match, 'api_football')),
      fetchToday: async () => (await callApiFootball('/fixtures', {
        date: new Date().toISOString().slice(0, 10),
      })).map((match) => normalizeMatch(match, 'api_football')),
    },
    {
      name: 'football_data',
      configured: getFootballDataKey,
      fetchLive: async () => {
        const data = await callFootballData('/matches', { status: 'LIVE' });
        return (data.matches || []).map((match) => normalizeMatch(match, 'football_data'));
      },
      fetchToday: async () => {
        const date = new Date().toISOString().slice(0, 10);
        const data = await callFootballData('/matches', { dateFrom: date, dateTo: date });
        return (data.matches || []).map((match) => normalizeMatch(match, 'football_data'));
      },
    },
  ];
  const providersTried = [];
  let emptyResult = null;

  for (const provider of providers) {
    if (!provider.configured()) continue;
    providersTried.push(provider.name);
    if (!(await isProviderAvailable(provider.name, 'global', null))
      || !(await isProviderAvailable(provider.name, 'tenant', tenantId))) {
      continue;
    }

    try {
      const matches = await provider.fetchLive();
      await incrementUsage(provider.name, 'global', null);
      await incrementUsage(provider.name, 'tenant', tenantId);
      if (matches.length) {
        return {
          demo: false,
          source: provider.name,
          updatedAt: new Date().toISOString(),
          matches,
        };
      }

      const todayMatches = await provider.fetchToday();
      await incrementUsage(provider.name, 'global', null);
      await incrementUsage(provider.name, 'tenant', tenantId);
      if (todayMatches.length) {
        return {
          demo: false,
          source: provider.name,
          fallback: 'today',
          updatedAt: new Date().toISOString(),
          matches: todayMatches,
        };
      }
      emptyResult ||= {
        demo: false,
        source: provider.name,
        updatedAt: new Date().toISOString(),
        matches: [],
      };
    } catch (error) {
      await recordError(provider.name, 'global', null, error);
      await recordError(provider.name, 'tenant', tenantId, error);
      if (!detectQuotaError(error)) throw error;
      await exhaustProvider(provider.name, tenantId);
    }
  }

  if (emptyResult) return emptyResult;

  const error = new Error('All football data providers are unavailable.');
  error.error = 'All football data providers unavailable';
  error.providersTried = providersTried;
  error.status = 503;
  throw error;
}

function getLiveMatches({ tenantId, force = false }) {
  if (!Number.isSafeInteger(tenantId) || tenantId <= 0) {
    throw new TypeError('A positive integer tenant ID is required.');
  }
  const cacheKey = `${tenantId}:live`;
  const now = Date.now();
  const cached = cache.get(cacheKey);
  if (!force && cached && now - cached.timestamp < CACHE_TTL_MS) return cached.promise;

  const promise = fetchLiveMatches(tenantId);
  const entry = { timestamp: now, promise };
  cache.set(cacheKey, entry);
  return promise.then(
    (value) => {
      entry.timestamp = Date.now();
      return value;
    },
    (error) => {
      if (cache.get(cacheKey) === entry) cache.delete(cacheKey);
      throw error;
    }
  );
}

module.exports = {
  getLiveMatches,
  getLeagues,
  getTeams,
  getSquad,
  callApiFootball,
  callFootballData,
  normalizeMatch,
  detectQuotaError,
};
