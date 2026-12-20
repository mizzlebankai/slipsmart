/*
 * The default in-memory store resets on restart and is not shared between
 * server instances. Production deployments should use Redis or rate-limit-sqlite.
 */
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const { createClient } = require('redis');
const { isProviderAvailable } = require('../services/providerUsage');

const redisClient = process.env.REDIS_URL
  ? createClient({ url: process.env.REDIS_URL })
  : null;

if (redisClient) {
  redisClient.on('error', (error) => {
    console.error('[rate-limit redis]', error.message);
  });
}

function createStore(prefix) {
  if (!redisClient) return undefined;
  return new RedisStore({
    prefix,
    sendCommand: (...args) => redisClient.sendCommand(args),
  });
}

function retryAfterSeconds(req, windowMs) {
  const resetTime = req.rateLimit?.resetTime;
  if (resetTime instanceof Date) {
    return Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000));
  }
  return Math.max(1, Math.ceil(windowMs / 1000));
}

function tooManyRequests(windowMs) {
  return (req, res) => {
    const retryAfter = retryAfterSeconds(req, windowMs);
    res.set('Retry-After', String(retryAfter));
    res.status(429).json({ error: 'Too many requests', retryAfter });
  };
}

function createLimiter({ name, windowMs, max, keyGenerator }) {
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0) {
    throw new TypeError('Rate-limit windowMs must be a positive integer.');
  }
  if (!Number.isSafeInteger(max) || max <= 0) {
    throw new TypeError('Rate-limit max must be a positive integer.');
  }

  let limiter;
  return (req, res, next) => {
    if (!limiter) {
      limiter = rateLimit({
        windowMs,
        max,
        keyGenerator,
        store: createStore(`slipsmart:${name}:`),
        standardHeaders: false,
        legacyHeaders: false,
        validate: { creationStack: false },
        handler: tooManyRequests(windowMs),
      });
    }
    return limiter(req, res, next);
  };
}

function perUserLimit({ windowMs, max }) {
  return createLimiter({
    name: `user-${windowMs}-${max}`,
    windowMs,
    max,
    keyGenerator: (req) => (
      req.user?.id
        ? `user:${req.user.id}`
        : `ip:${ipKeyGenerator(req.ip)}`
    ),
  });
}

function perTenantLimit({ windowMs, max }) {
  return createLimiter({
    name: `tenant-${windowMs}-${max}`,
    windowMs,
    max,
    keyGenerator: (req) => {
      if (!req.tenant?.id) throw new Error('Tenant context is required for this rate limit.');
      return `tenant:${req.tenant.id}`;
    },
  });
}

function globalIpLimit({ windowMs, max }) {
  return createLimiter({
    name: `global-ip-${windowMs}-${max}`,
    windowMs,
    max,
    keyGenerator: (req) => ipKeyGenerator(req.ip),
  });
}

function globalProviderLimit(provider) {
  const providers = Array.isArray(provider) ? provider : [provider];
  if (!providers.length || providers.some((name) => typeof name !== 'string' || !name.trim())) {
    throw new TypeError('At least one provider name is required.');
  }

  return async (req, res, next) => {
    const availability = await Promise.all(
      providers.map((name) => isProviderAvailable(name, 'global', null))
    );
    if (availability.some(Boolean)) return next();
    return res.status(503).json({
      error: 'Service temporarily at capacity, try again later',
    });
  };
}

async function connectRateLimitStore() {
  if (process.env.VERCEL && !redisClient) {
    console.warn('[rate-limit] REDIS_URL not set — falling back to in-memory rate limiting (not shared across serverless instances).');
    return;
  }
  if (redisClient && !redisClient.isOpen) {
    try {
      await redisClient.connect();
    } catch {
      // Redis unavailable — fall back to in-memory rate limiting.
      redisClient?.quit?.();
    }
  }
}

async function closeRateLimitStore() {
  if (redisClient?.isOpen) await redisClient.quit();
}

module.exports = {
  perUserLimit,
  perTenantLimit,
  globalIpLimit,
  globalProviderLimit,
  connectRateLimitStore,
  closeRateLimitStore,
};
