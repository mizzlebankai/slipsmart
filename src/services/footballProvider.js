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
  callApiFootball,
  callFootballData,
  normalizeMatch,
  detectQuotaError,
};
