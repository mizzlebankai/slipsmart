// In-memory limits are local to this process and are not shared across instances.
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { isProviderAvailable } = require('../services/providerUsage');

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

module.exports = {
  perUserLimit,
  perTenantLimit,
  globalIpLimit,
  globalProviderLimit,
};
