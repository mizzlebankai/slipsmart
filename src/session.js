const crypto = require('crypto');
const db = require('./db');
const firebase = require('./services/firebase');

const SESSION_TTL = 30 * 24 * 60 * 60 * 1000;
const USER_SELECT = `
  SELECT u.id, u.email, u.name, u.ai_credits, u.is_admin, u.is_banned, u.role, u.status,
    u.balance, u.kyc_status, u.created_at,
    u.tenant_id, t.slug AS tenant_slug
  FROM users u LEFT JOIN tenants t ON t.id = u.tenant_id`;

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > -1) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

async function createSession(res, userId) {
  const sid = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  await db.prepare('INSERT INTO sessions (sid, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(sid, userId, now, now + SESSION_TTL);
  res.cookie('sid', sid, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: SESSION_TTL,
    path: '/',
  });
  return sid;
}

async function destroySession(req, res) {
  const sid = parseCookies(req).sid;
  if (sid) await db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
  res.clearCookie('sid', { path: '/' });
}

async function attachSession(req, res, next) {
  req.cookies = parseCookies(req);
  req.user = null;
  const isSuperadminRoute = req.path === '/api/superadmin' || req.path.startsWith('/api/superadmin/');
  if (!req.tenant && !isSuperadminRoute) return next();
  const globalLookup = isSuperadminRoute || Boolean(req.impersonation);
  const tenantId = req.tenant?.id;
  let authenticatedUser = null;

  const authorization = req.headers.authorization || '';
  if (authorization.startsWith('Bearer ')) {
    let decoded;
    try {
      decoded = await firebase.verifyIdToken(authorization.slice(7));
    } catch (err) {
      if (process.env.NODE_ENV !== 'production') {
        console.error('[firebase auth]', err.code || err.name || 'unknown', err.message || err);
      }
      req.firebaseAuthError = err;
    }
    if (decoded) {
      req.firebaseEmailVerified = decoded.email_verified === true;
      const email = String(decoded.email || '').toLowerCase();
      const profile = await firebase.getUserProfile(decoded.uid);
      const isAdmin = adminEmails().includes(email) || decoded.admin === true || profile?.role === 'admin';
      authenticatedUser = globalLookup
        ? await db.prepare(`${USER_SELECT} WHERE u.firebase_uid = ?`)
          .get(decoded.uid)
        : await db.prepare(`${USER_SELECT} WHERE u.firebase_uid = ? AND u.tenant_id = ?`)
          .get(decoded.uid, tenantId);
      if (!authenticatedUser && !globalLookup) {
        authenticatedUser = await db.prepare(`${USER_SELECT} WHERE u.firebase_uid = ? AND u.role = 'superadmin'`)
          .get(decoded.uid);
      }
      if (!authenticatedUser && req.tenant && !req.impersonation) {
        const existing = await db.prepare('SELECT id FROM users WHERE email = ? AND tenant_id = ?').get(email, tenantId);
        if (existing) {
          await db.prepare('UPDATE users SET firebase_uid = ?, is_admin = ? WHERE id = ? AND tenant_id = ?')
            .run(decoded.uid, isAdmin ? 1 : 0, existing.id, tenantId);
        } else {
          const result = await db.prepare(
            'INSERT INTO users (firebase_uid, email, name, password_hash, is_admin, created_at, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
          ).run(decoded.uid, email, decoded.name || email.split('@')[0], '', isAdmin ? 1 : 0, Date.now(), tenantId);
          await firebase.createUserProfile(decoded.uid, { email, name: decoded.name || '', role: isAdmin ? 'admin' : 'user' });
          authenticatedUser = await db.prepare(`${USER_SELECT} WHERE u.id = ? AND u.tenant_id = ?`)
            .get(Number(result.lastInsertRowid), tenantId);
        }
        if (!authenticatedUser) {
          authenticatedUser = await db.prepare(`${USER_SELECT} WHERE u.firebase_uid = ? AND u.tenant_id = ?`)
            .get(decoded.uid, tenantId);
        }
      }
      req.firebaseUid = decoded.uid;
      if (authenticatedUser && Boolean(authenticatedUser.is_admin) !== isAdmin) {
        await db.prepare(
          globalLookup
            ? 'UPDATE users SET is_admin = ? WHERE id = ?'
            : 'UPDATE users SET is_admin = ? WHERE id = ? AND tenant_id = ?'
        ).run(...(globalLookup ? [isAdmin ? 1 : 0, authenticatedUser.id] : [isAdmin ? 1 : 0, authenticatedUser.id, tenantId]));
        authenticatedUser.is_admin = isAdmin ? 1 : 0;
      }
      if (!req.firebaseEmailVerified) authenticatedUser = null;
    }
  }

  const sid = req.cookies.sid;
  if (!authenticatedUser && sid) {
    const row = await db.prepare('SELECT * FROM sessions WHERE sid = ?').get(sid);
    if (row && row.expires_at > Date.now()) {
      authenticatedUser = globalLookup
        ? await db.prepare(`${USER_SELECT} WHERE u.id = ?`)
          .get(row.user_id)
        : await db.prepare(`${USER_SELECT} WHERE u.id = ? AND u.tenant_id = ?`)
          .get(row.user_id, tenantId);
      if (!authenticatedUser && !globalLookup) {
        authenticatedUser = await db.prepare(`${USER_SELECT} WHERE u.id = ? AND u.role = 'superadmin'`)
          .get(row.user_id);
      }
      if (authenticatedUser) {
        req.sessionId = sid;
      }
    } else if (row) {
      await db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
    }
  }

  if (authenticatedUser?.is_banned) authenticatedUser = null;

  if (req.impersonation) {
    if (!authenticatedUser || authenticatedUser.id !== req.impersonation.actorUserId || authenticatedUser.role !== 'superadmin') {
      return res.status(403).json({ error: 'Superadmin authentication is required for impersonation.' });
    }
    const subadmin = await db.prepare(
      `${USER_SELECT} WHERE u.id = ? AND u.tenant_id = ? AND u.role = 'subadmin' AND u.is_banned = 0`
    ).get(req.tenant.owner_user_id, req.tenant.id);
    if (!subadmin) return res.status(403).json({ error: 'Tenant has no active subadmin to impersonate.' });
    req.impersonator = authenticatedUser;
    req.user = {
      ...subadmin,
      ai_credits: subadmin.ai_credits + req.tenant.ai_credits,
    };
  } else {
    req.user = authenticatedUser && req.tenant
      ? {
        ...authenticatedUser,
        ai_credits: authenticatedUser.ai_credits + req.tenant.ai_credits,
      }
      : authenticatedUser;
  }
  next();
}

function adminEmails() {
  return (process.env.ADMIN_EMAILS || '').split(',').map((email) => email.trim().toLowerCase()).filter(Boolean);
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in first.' });
  if (process.env.DEMO_MODE === 'false' && firebase.isConfigured() && !req.firebaseEmailVerified) {
    return res.status(403).json({ error: 'Please verify your email address before continuing.' });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please log in first.' });
  if (process.env.DEMO_MODE === 'false' && firebase.isConfigured() && !req.firebaseEmailVerified) {
    return res.status(403).json({ error: 'Please verify your email address before continuing.' });
  }
  if (!req.user.is_admin && !['superadmin', 'subadmin'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  next();
}

function requireTenantMatch(user, tenantId) {
  if (user?.role === 'subadmin' && Number(user.tenant_id) !== Number(tenantId)) {
    const error = new Error('Subadmins may only act within their own tenant.');
    error.status = 403;
    throw error;
  }
}

module.exports = {
  attachSession,
  createSession,
  destroySession,
  requireAuth,
  requireAdmin,
  requireTenantMatch,
};
