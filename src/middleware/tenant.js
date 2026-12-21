const db = require('../db');
const crypto = require('crypto');

const APP_DOMAIN = (process.env.APP_DOMAIN || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
const MANAGED_PLATFORM_DOMAINS = new Set(['vercel.app']);
const IMPERSONATION_SECRET = process.env.IMPERSONATION_SECRET
  || process.env.SESSION_SECRET
  || crypto.randomBytes(32).toString('hex');
const IMPERSONATION_TTL_SECONDS = 15 * 60;

function signImpersonationToken({ actorUserId, tenantId }) {
  const payload = Buffer.from(JSON.stringify({
    actorUserId,
    tenantId,
    expiresAt: Math.floor(Date.now() / 1000) + IMPERSONATION_TTL_SECONDS,
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', IMPERSONATION_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyImpersonationToken(token) {
  if (typeof token !== 'string') return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra) return null;
  const expected = crypto.createHmac('sha256', IMPERSONATION_SECRET).update(payload).digest();
  let supplied;
  try {
    supplied = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!Number.isSafeInteger(parsed.actorUserId) || !Number.isSafeInteger(parsed.tenantId)
      || !Number.isSafeInteger(parsed.expiresAt) || parsed.expiresAt <= Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isTenantResolutionExempt(pathname) {
  return pathname === '/health'
    || pathname === '/api/config'
    || pathname === '/api/superadmin'
    || pathname.startsWith('/api/superadmin/');
}

function notFound(res) {
  return res.status(404).json({ error: 'Tenant not found' });
}

function rewriteTenantPath(req, res, next) {
  const match = req.path.match(/^\/t\/([^/]+)(\/.*)?$/);
  if (!match) return next();

  try {
    req.tenantPathSlug = decodeURIComponent(match[1]).toLowerCase();
  } catch {
    req.tenantPathSlug = '';
  }
  req.url = `${match[2] || '/'}${req.url.slice(req.path.length)}`;
  return next();
}

async function resolveTenant(req, res, next) {
  if (isTenantResolutionExempt(req.path)) return next();

  const impersonationHeader = req.headers['x-impersonate-tenant'];
  if (impersonationHeader !== undefined) {
    const impersonation = verifyImpersonationToken(impersonationHeader);
    if (!impersonation) return res.status(401).json({ error: 'Invalid or expired impersonation token.' });
    const tenant = await db.prepare("SELECT * FROM tenants WHERE id = ? AND status = 'active'").get(impersonation.tenantId);
    if (!tenant) return notFound(res);
    req.impersonation = impersonation;
    req.tenant = tenant;
    return next();
  }

  if (req.tenantPathSlug !== undefined) {
    const tenant = /^[a-z0-9][a-z0-9-]*$/.test(req.tenantPathSlug)
      ? await db.getTenantBySlug(req.tenantPathSlug)
      : null;
    if (!tenant || tenant.status !== 'active') return notFound(res);
    req.tenant = tenant;
    return next();
  }

  const hostname = String(req.hostname || '').toLowerCase();
  let tenant = await db.getTenantByDomain(hostname);
  let selectorWasProvided = Boolean(tenant);

  if (!tenant && APP_DOMAIN && !MANAGED_PLATFORM_DOMAINS.has(APP_DOMAIN)
    && hostname.endsWith(`.${APP_DOMAIN}`)) {
    const slug = hostname.slice(0, -(APP_DOMAIN.length + 1));
    if (slug) {
      selectorWasProvided = true;
      tenant = await db.getTenantBySlug(slug);
    }
  }

  if (!selectorWasProvided) {
    const headerTenant = req.headers['x-tenant-id'];
    if (typeof headerTenant === 'string' && headerTenant.trim()) {
      const tenantId = headerTenant.trim();
      if (process.env.NODE_ENV !== 'production' || /^[a-z0-9][a-z0-9-]*$/i.test(tenantId)) {
        selectorWasProvided = true;
        tenant = /^\d+$/.test(tenantId)
          ? await db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(tenantId))
          : await db.getTenantBySlug(tenantId);
      }
    }
  }

  if (!selectorWasProvided && typeof req.query.tenant === 'string' && req.query.tenant.trim()) {
    selectorWasProvided = true;
    tenant = await db.getTenantBySlug(req.query.tenant.trim());
  }

  if (!selectorWasProvided) {
    tenant = await db.getTenantBySlug('default');
  }

  if (!tenant || tenant.status !== 'active') return notFound(res);

  req.tenant = tenant;
  return next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    return next();
  };
}

function scopeToTenant(req) {
  if (!req.tenant) throw new Error('Tenant context is required.');
  return req.tenant.id;
}

module.exports = {
  APP_DOMAIN,
  rewriteTenantPath,
  resolveTenant,
  requireRole,
  scopeToTenant,
  signImpersonationToken,
};
