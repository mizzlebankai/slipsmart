const crypto = require('crypto');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const multer = require('multer');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../session');
const paystack = require('../services/paystack');
const matchSimulation = require('../services/matchSimulation');

const router = express.Router();
const currency = () => process.env.CURRENCY_CODE || 'GHS';
const kycUploadsDir = path.resolve(
  process.env.SLIPSMART_KYC_UPLOADS_DIR
    || (process.env.SLIPSMART_UPLOADS_DIR
      ? path.join(process.env.SLIPSMART_UPLOADS_DIR, 'kyc')
      : path.join(os.tmpdir(), 'slipsmart-kyc'))
);
fs.mkdirSync(kycUploadsDir, { recursive: true });
const kycRetentionDays = (() => {
  const value = Number(process.env.KYC_RETENTION_DAYS);
  return Number.isSafeInteger(value) && value > 0 ? value : 365;
})();
const kycUpload = multer({
  storage: multer.diskStorage({
    destination: kycUploadsDir,
    filename: (_req, file, callback) => {
      const extension = path.extname(file.originalname).toLowerCase();
      callback(null, `${crypto.randomBytes(24).toString('hex')}${extension}`);
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    if (['application/pdf', 'image/jpeg', 'image/png'].includes(file.mimetype)) {
      callback(null, true);
    } else {
      callback(new Error('KYC documents must be PDF, JPEG or PNG files.'));
    }
  },
});
const minor = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
};

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    status: user.status,
    balance: user.balance,
    kycStatus: user.kyc_status,
    isAdmin: Boolean(user.is_admin),
  };
}

async function ledgerInsert(tx, { tenantId, userId, type, amount, balanceAfter, reference, metadata = {} }) {
  if (await tx.prepare('SELECT 1 FROM ledger_entries WHERE reference = ?').get(reference)) return false;
  await tx.prepare(
    `INSERT INTO ledger_entries
      (tenant_id, user_id, type, amount, balance_after, currency_code, reference, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(tenantId, userId, type, amount, balanceAfter, currency(), reference, JSON.stringify(metadata), Date.now());
  return true;
}

async function auditInsert(tx, actorUserId, tenantId, action, targetType, targetId, metadata = {}) {
  await tx.prepare(
    `INSERT INTO audit_logs (actor_user_id, tenant_id, action, target_type, target_id, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(actorUserId, tenantId, action, targetType, String(targetId), JSON.stringify(metadata), Date.now());
}

async function fulfillPayment(reference, verified) {
  if (!reference || !verified) throw new Error('A verified payment is required.');
  return db.transaction(async () => {
    const event = await db.prepare('SELECT * FROM payment_events WHERE reference = ? FOR UPDATE').get(reference);
    if (!event) throw new Error('Payment event not found.');
    if (event.purpose !== verified.purpose) throw new Error('Payment purpose mismatch.');
    if (event.amount !== verified.amount || event.currency !== verified.currency) {
      throw new Error('Paid amount or currency mismatch.');
    }
    if (event.status === 'completed') return false;

    const user = await db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ? FOR UPDATE')
      .get(event.user_id, event.tenant_id);
    if (!user) throw new Error('Payment user not found.');

    let balanceAfter = user.balance;
    let type;
    let amount;
    if (event.purpose === 'registration') {
      if (user.status === 'active') {
        await db.prepare("UPDATE payment_events SET status = 'completed', paid_at = ?, paystack_transaction_id = ? WHERE id = ?")
          .run(Date.now(), verified.transactionId || null, event.id);
        return false;
      }
      amount = minor('STARTING_BALANCE_MINOR', 0);
      balanceAfter += amount;
      type = 'registration_bonus';
      await db.prepare("UPDATE users SET status = 'active', balance = ? WHERE id = ?")
        .run(balanceAfter, user.id);
    } else {
      amount = event.amount;
      balanceAfter += amount;
      type = 'deposit';
      await db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
    }

    await ledgerInsert(db, {
      tenantId: event.tenant_id,
      userId: event.user_id,
      type,
      amount,
      balanceAfter,
      reference: `pay:${reference}`,
      metadata: { purpose: event.purpose, paymentReference: reference },
    });
    await db.prepare(
      "UPDATE payment_events SET status = 'completed', paid_at = ?, paystack_transaction_id = ? WHERE id = ?"
    ).run(Date.now(), verified.transactionId || null, event.id);
    await auditInsert(db, event.user_id, event.tenant_id, 'payment.fulfilled', 'payment_event', event.id, {
      purpose: event.purpose,
      reference,
    });
    return true;
  });
}

async function initializePayment(req, purpose) {
  const user = await db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ?')
    .get(req.user.id, req.tenant.id);
  if (!user) return null;
  if (purpose === 'registration' && user.status !== 'pending_payment') {
    const error = new Error('Registration payment is not required.');
    error.status = 409;
    throw error;
  }
  if (purpose === 'deposit' && user.status !== 'active') {
    const error = new Error('Activate your account before depositing.');
    error.status = 403;
    throw error;
  }

  const amount = purpose === 'registration'
    ? minor('REGISTRATION_FEE_MINOR', 1000)
    : Number(req.body?.amount);
  if (!Number.isSafeInteger(amount)
    || (purpose === 'deposit' && amount < minor('MIN_DEPOSIT_MINOR', 100))) {
    const error = new Error('Deposit amount is below the configured minimum.');
    error.status = 400;
    throw error;
  }
  if (purpose === 'deposit' && amount > minor('MAX_DEPOSIT_MINOR', 1000000)) {
    const error = new Error('Deposit amount exceeds the configured maximum.');
    error.status = 400;
    throw error;
  }

  const reference = paystack.newReference(purpose === 'registration' ? 'REG' : 'DEP');
  await db.prepare(
    `INSERT INTO payment_events
      (tenant_id, user_id, purpose, amount, currency, reference, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`
  ).run(req.tenant.id, req.user.id, purpose, amount, currency(), reference, Date.now());

  const initialized = await paystack.initializeTransaction({
    email: user.email,
    amount,
    currency: currency(),
    reference,
    callbackUrl: req.body?.callbackUrl || undefined,
  });
  return { reference, authorizationUrl: initialized.authorization_url, amount, currency: currency() };
}

router.post('/registration/initialize', requireAuth, async (req, res) => {
  res.json(await initializePayment(req, 'registration'));
});

router.post('/wallet/deposit/initialize', requireAuth, async (req, res) => {
  res.json(await initializePayment(req, 'deposit'));
});

router.get('/payments/verify/:reference', requireAuth, async (req, res) => {
  const event = await db.prepare('SELECT * FROM payment_events WHERE reference = ? AND user_id = ?')
    .get(req.params.reference, req.user.id);
  if (!event) return res.status(404).json({ error: 'Payment not found.' });
  if (event.status === 'completed') return res.json({ status: 'completed' });
  const tx = await paystack.verifyTransaction(event.reference);
  if (tx.status !== 'success') return res.status(400).json({ error: 'Payment has not succeeded.' });
  await fulfillPayment(event.reference, {
    purpose: event.purpose,
    amount: tx.amount,
    currency: tx.currency,
    transactionId: tx.id,
  });
  res.json({ status: 'completed' });
});

router.get('/wallet', requireAuth, async (req, res) => {
  const user = await db.prepare('SELECT balance, kyc_status FROM users WHERE id = ?').get(req.user.id);
  const entries = await db.prepare(
    `SELECT type, amount, balance_after, reference, created_at FROM ledger_entries
     WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 100`
  ).all(req.user.id);
  res.json({ balance: user.balance, currency: currency(), kycStatus: user.kyc_status, entries });
});

router.get('/matches', async (req, res) => {
  const rows = await db.prepare(
    `SELECT id, league, home_team, away_team, home_team_logo, away_team_logo,
       home_odds, draw_odds, away_odds, status, result, kickoff_at,
       home_goals, away_goals, home_corners, away_corners, minute, activity, scorer,
       simulation_started_at, simulation_duration_ms, events_json,
       home_possession, away_possession, simulation_settled, simulation_target
     FROM matches WHERE tenant_id = ? ORDER BY kickoff_at ASC`
  ).all(req.tenant.id);
  res.json({ matches: rows.map((match) => matchSimulation.toApiMatch(match)) });
});

router.post('/admin/matches', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const odds = [b.homeOdds, b.drawOdds, b.awayOdds].map(Number);
  const simulationTarget = b.simulationTarget || 'draw';
  const toNumericId = (value) => {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  const homeTeamId = toNumericId(b.homeTeamId);
  const awayTeamId = toNumericId(b.awayTeamId);
  const requestedLeagueId = b.leagueId ? toNumericId(b.leagueId) : null;
  if (typeof b.homeTeam !== 'string' || !b.homeTeam.trim()
    || typeof b.awayTeam !== 'string' || !b.awayTeam.trim()
    || (b.leagueId && !requestedLeagueId)
    || (requestedLeagueId && (!homeTeamId || !awayTeamId))
    || odds.some((v) => !Number.isSafeInteger(v) || v < 100)
    || !Number.isSafeInteger(Number(b.kickoffAt))
    || !['home', 'draw', 'away'].includes(simulationTarget)
    || ((homeTeamId === null) !== (awayTeamId === null))) {
    return res.status(400).json({ error: 'Home team, away team, valid odds, and kickoff time are required.' });
  }

  let dbLeagueId = requestedLeagueId;
  if (dbLeagueId) {
    const league = await db.prepare('SELECT id FROM leagues WHERE id = ? AND tenant_id = ?')
      .get(dbLeagueId, req.tenant.id);
    if (!league) return res.status(400).json({ error: 'Selected league is not available in this tenant.' });
  }

  let homeTeam = null;
  let awayTeam = null;
  if (homeTeamId && awayTeamId) {
    [homeTeam, awayTeam] = await Promise.all([
      db.prepare('SELECT id, name, logo, league_id FROM teams WHERE id = ? AND tenant_id = ? AND active = 1')
        .get(homeTeamId, req.tenant.id),
      db.prepare('SELECT id, name, logo, league_id FROM teams WHERE id = ? AND tenant_id = ? AND active = 1')
        .get(awayTeamId, req.tenant.id),
    ]);
    if (!homeTeam || !awayTeam) {
      return res.status(400).json({ error: 'Selected teams are not available in this tenant.' });
    }
    if (homeTeam.id === awayTeam.id || homeTeam.league_id !== awayTeam.league_id
      || (dbLeagueId && Number(homeTeam.league_id) !== dbLeagueId)) {
      return res.status(400).json({ error: 'Select two different teams from the selected league.' });
    }
    dbLeagueId = Number(homeTeam.league_id);
  }

  const now = Date.now();
  const safeLogo = (value) => {
    const url = String(value || '').trim();
    return /^https?:\/\//i.test(url) ? url : '';
  };
  const result = await db.prepare(
    `INSERT INTO matches
      (tenant_id, league_id, league, home_team, away_team, home_team_id, away_team_id,
       home_team_logo, away_team_logo,
       home_odds, draw_odds, away_odds, status, kickoff_at, simulation_target,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    req.tenant.id,
    dbLeagueId,
    String(b.league || '').trim(),
    homeTeam?.name || b.homeTeam.trim(),
    awayTeam?.name || b.awayTeam.trim(),
    homeTeamId,
    awayTeamId,
    safeLogo(homeTeam?.logo || b.homeTeamLogo),
    safeLogo(awayTeam?.logo || b.awayTeamLogo),
    odds[0],
    odds[1],
    odds[2],
    'scheduled',
    Number(b.kickoffAt),
    simulationTarget,
    now,
    now
  );
  res.status(201).json({ id: Number(result.lastInsertRowid) });
});

router.put('/admin/matches/:id', requireAdmin, async (req, res) => {
  const match = await db.prepare('SELECT * FROM matches WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, req.tenant.id);
  if (!match) return res.status(404).json({ error: 'Match not found.' });
  if (match.status !== 'scheduled') {
    return res.status(400).json({ error: 'Only scheduled matches can be started.' });
  }
  try {
    await matchSimulation.startMatch(match);
  } catch (error) {
    return res.status(error.status || 500).json({ error: error.message });
  }
  res.json({ ok: true });
});

router.post('/admin/matches/:id/events', requireAdmin, async (req, res) => {
  const b = req.body || {};
  const type = String(b.type || 'Goal').trim();
  if (!['Goal', 'Corner', 'Yellow card', 'Red card', 'Shot', 'Save', 'Foul', 'Injury', 'Penalty', 'Own goal'].includes(type)) {
    return res.status(400).json({ error: 'Invalid event type.' });
  }
  const team = b.team;
  if (!['home', 'away'].includes(team)) return res.status(400).json({ error: 'Home or away team is required.' });
  const minute = Number(b.minute);
  if (!Number.isSafeInteger(minute) || minute < 0 || minute > 90) {
    return res.status(400).json({ error: 'Minute must be between 0 and 90.' });
  }
  const playerId = b.playerId || null;
  const playerName = String(b.playerName || '').trim();
  const detail = String(b.detail || (type === 'Goal' ? 'Goal' : type)).trim();
  try {
    const updated = await matchSimulation.addMatchEvent(Number(req.params.id), req.tenant.id, {
      type, team, playerId, playerName, detail, minute,
    });
    res.json({ ok: true, match: matchSimulation.toApiMatch(updated) });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

router.delete('/admin/matches/:id', requireAdmin, async (req, res) => {
  const match = await db.prepare('SELECT * FROM matches WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, req.tenant.id);
  if (!match) return res.status(404).json({ error: 'Match not found.' });
  if (match.status !== 'finished') {
    return res.status(400).json({ error: 'Only finished matches can be deleted.' });
  }
  const betHistory = await db.prepare('SELECT count(*) AS count FROM bet_legs WHERE match_id = ?')
    .get(match.id);
  if (Number(betHistory.count) > 0) {
    return res.status(409).json({ error: 'Matches with bet history cannot be deleted.' });
  }
  await db.transaction(async () => {
    await db.prepare('DELETE FROM match_events WHERE match_id = ?').run(match.id);
    await db.prepare('DELETE FROM matches WHERE id = ? AND tenant_id = ?').run(match.id, req.tenant.id);
    await auditInsert(db, req.user.id, req.tenant.id, 'match.deleted', 'match', match.id, {
      home_team: match.home_team,
      away_team: match.away_team,
      result: match.result,
    });
  });
  res.json({ ok: true });
});

async function settleMatchBets(match, tenantId, result, actorUserId, action) {
  const betIds = await db.prepare('SELECT DISTINCT bet_id FROM bet_legs WHERE match_id = ?').all(match.id);
  let paid = 0;
  let settled = 0;
  for (const { bet_id: betId } of betIds) {
    const bet = await db.prepare('SELECT * FROM bets WHERE id = ? AND tenant_id = ? FOR UPDATE')
      .get(betId, tenantId);
    if (!bet || bet.status !== 'pending') continue;
    await db.prepare("UPDATE bet_legs SET status = CASE WHEN selection = ? THEN 'won' ELSE 'lost' END WHERE match_id = ? AND status = 'pending'")
      .run(result, match.id);
    const legs = await db.prepare('SELECT status FROM bet_legs WHERE bet_id = ?').all(bet.id);
    const status = legs.every((leg) => leg.status === 'won')
      ? 'won'
      : legs.some((leg) => leg.status === 'lost') ? 'lost' : 'pending';
    if (status === 'pending') continue;
    await db.prepare('UPDATE bets SET status = ? WHERE id = ?').run(status, bet.id);
    settled += 1;
    if (status === 'won') {
      const user = await db.prepare('SELECT balance FROM users WHERE id = ? FOR UPDATE').get(bet.user_id);
      const balanceAfter = user.balance + bet.potential_payout;
      await db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, bet.user_id);
      await ledgerInsert(db, {
        tenantId,
        userId: bet.user_id,
        type: 'bet_payout',
        amount: bet.potential_payout,
        balanceAfter,
        reference: `payout:${bet.id}`,
        metadata: { matchId: match.id, result },
      });
      paid += bet.potential_payout;
    }
  }
  await auditInsert(db, actorUserId, tenantId, action, 'match', match.id, { result, settled, paid });
  return { settled, paid };
}

router.post('/admin/matches/:id/result', requireAdmin, async (req, res) => {
  return res.status(405).json({ error: 'Manual result setting is disabled. Match results are derived from goals added during the live simulation.' });
});

async function syncMatchSimulation() {
  await matchSimulation.tickLiveMatches();
  const unsettledMatches = await db.prepare(
    `SELECT * FROM matches
     WHERE status = 'finished' AND simulation_started_at IS NOT NULL
       AND simulation_settled = false`
  ).all();
  for (const match of unsettledMatches) {
    await db.transaction(async () => {
      const current = await db.prepare(
        'SELECT * FROM matches WHERE id = ? AND tenant_id = ? AND status = \'finished\' FOR UPDATE'
      ).get(match.id, match.tenant_id);
      if (!current || Number(current.simulation_settled) === 1) return;
      await settleMatchBets(
        current,
        current.tenant_id,
        current.result,
        null,
        'match.simulation.finished'
      );
      await db.prepare('UPDATE matches SET simulation_settled = true WHERE id = ? AND tenant_id = ?')
        .run(current.id, current.tenant_id);
    });
  }
  return unsettledMatches.length;
}

router.post('/bets', requireAuth, async (req, res) => {
  const stake = Number(req.body?.stake);
  if (!Number.isSafeInteger(stake) || stake <= 0) return res.status(400).json({ error: 'Stake must be a positive integer.' });
  let legs = req.body?.legs;
  if (req.body?.bookingCode) {
    const code = await db.prepare('SELECT * FROM booking_codes WHERE code = ? AND tenant_id = ?')
      .get(String(req.body.bookingCode).toUpperCase(), req.tenant.id);
    if (!code || code.expires_at <= Date.now()) return res.status(404).json({ error: 'Booking code is invalid or expired.' });
    legs = await db.prepare('SELECT match_id, selection, odds FROM booking_code_legs WHERE booking_code_id = ?')
      .all(code.id);
  }
  if (!Array.isArray(legs) || !legs.length) return res.status(400).json({ error: 'At least one bet leg is required.' });

  const created = await db.transaction(async () => {
    const user = await db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ? FOR UPDATE')
      .get(req.user.id, req.tenant.id);
    if (!user || user.status !== 'active') {
      const error = new Error('An active account is required to place bets.');
      error.status = 403;
      throw error;
    }
    if (stake > user.balance) {
      const error = new Error('Insufficient balance.');
      error.status = 400;
      throw error;
    }
    let oddsProduct = 1;
    const frozen = [];
    const matchIds = new Set();
    for (const leg of legs) {
      const matchId = Number(leg.match_id ?? leg.matchId);
      const selection = leg.selection;
      if (!Number.isInteger(matchId) || matchIds.has(matchId) || !['home', 'draw', 'away'].includes(selection)) {
        const error = new Error('Invalid or duplicate bet leg.');
        error.status = 400;
        throw error;
      }
      matchIds.add(matchId);
      const match = await db.prepare('SELECT * FROM matches WHERE id = ? AND tenant_id = ? FOR UPDATE')
        .get(matchId, req.tenant.id);
      if (!match || match.status === 'finished') {
        const error = new Error('A match is not available for betting.');
        error.status = 400;
        throw error;
      }
      const odds = Number(match[`${selection}_odds`]);
      if (!Number.isSafeInteger(odds) || odds < 100) {
        const error = new Error('Invalid odds.');
        error.status = 400;
        throw error;
      }
      frozen.push({ matchId, selection, odds });
      oddsProduct *= odds;
    }
    const totalOdds = Math.round(oddsProduct / (100 ** (frozen.length - 1)));
    const potentialPayout = Math.floor(stake * oddsProduct / (100 ** frozen.length));
    const balanceAfter = user.balance - stake;
    const betResult = await db.prepare(
      `INSERT INTO bets (tenant_id, user_id, stake, total_odds, potential_payout, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?)`
    ).run(req.tenant.id, req.user.id, stake, totalOdds, potentialPayout, Date.now());
    const betId = Number(betResult.lastInsertRowid);
    for (const leg of frozen) {
      await db.prepare('INSERT INTO bet_legs (bet_id, match_id, selection, odds) VALUES (?, ?, ?, ?)')
        .run(betId, leg.matchId, leg.selection, leg.odds);
    }
    await db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, req.user.id);
    await ledgerInsert(db, {
      tenantId: req.tenant.id,
      userId: req.user.id,
      type: 'bet_stake',
      amount: -stake,
      balanceAfter,
      reference: `bet:${betId}`,
      metadata: { betId, legs: frozen },
    });
    return { id: betId, stake, totalOdds, potentialPayout, status: 'pending' };
  });
  res.status(201).json(created);
});

router.get('/bets/mine', requireAuth, async (req, res) => {
  const bets = await db.prepare(
    `SELECT id, stake, total_odds, potential_payout, status, created_at
     FROM bets WHERE user_id = ? AND tenant_id = ? ORDER BY created_at DESC`
  ).all(req.user.id, req.tenant.id);
  for (const bet of bets) {
    bet.legs = await db.prepare(
      `SELECT bl.match_id, bl.selection, bl.odds, bl.status, m.home_team, m.away_team
       FROM bet_legs bl JOIN matches m ON m.id = bl.match_id WHERE bl.bet_id = ?`
    ).all(bet.id);
  }
  res.json({ bets });
});

router.post('/booking-codes', requireAuth, async (req, res) => {
  const legs = req.body?.legs;
  if (!Array.isArray(legs) || !legs.length) return res.status(400).json({ error: 'At least one leg is required.' });
  const code = crypto.randomBytes(4).toString('hex').toUpperCase();
  const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
  const result = await db.transaction(async () => {
    const created = await db.prepare(
      'INSERT INTO booking_codes (tenant_id, user_id, code, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(req.tenant.id, req.user.id, code, expiresAt, Date.now());
    const id = Number(created.lastInsertRowid);
    for (const leg of legs) {
      const match = await db.prepare('SELECT * FROM matches WHERE id = ? AND tenant_id = ?')
        .get(Number(leg.match_id ?? leg.matchId), req.tenant.id);
      if (!match || match.status === 'finished' || !['home', 'draw', 'away'].includes(leg.selection)) {
        const error = new Error('A booking-code leg is invalid or finished.');
        error.status = 400;
        throw error;
      }
      await db.prepare(
        'INSERT INTO booking_code_legs (booking_code_id, match_id, selection, odds) VALUES (?, ?, ?, ?)'
      ).run(id, match.id, leg.selection, match[`${leg.selection}_odds`]);
    }
    return id;
  });
  res.status(201).json({ code, expiresAt, id: result });
});

router.get('/booking-codes/:code', requireAuth, async (req, res) => {
  const code = await db.prepare('SELECT * FROM booking_codes WHERE code = ? AND tenant_id = ?')
    .get(String(req.params.code).toUpperCase(), req.tenant.id);
  if (!code || code.expires_at <= Date.now()) return res.status(404).json({ error: 'Booking code not found or expired.' });
  const legs = await db.prepare(
    `SELECT bcl.match_id, bcl.selection, bcl.odds, m.status
     FROM booking_code_legs bcl JOIN matches m ON m.id = bcl.match_id WHERE bcl.booking_code_id = ?`
  ).all(code.id);
  if (legs.some((leg) => leg.status === 'finished')) return res.status(400).json({ error: 'Booking code contains a finished match.' });
  res.json({ code: code.code, expiresAt: code.expires_at, legs });
});

router.post('/kyc', requireAuth, kycUpload.single('document'), async (req, res) => {
  const documentType = String(req.body?.documentType || '').trim();
  const fullName = String(req.body?.fullName || '').trim();
  const dateOfBirth = String(req.body?.dateOfBirth || '').trim();
  const allowedTypes = ['ghana_card', 'passport', 'voters_id', 'drivers_license', 'other'];
  if (!allowedTypes.includes(documentType)) {
    if (req.file) fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: 'Select a valid document type.' });
  }
  if (!fullName || !dateOfBirth || !req.file || req.body?.consent !== 'true') {
    if (req.file) fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: 'Full name, date of birth and a document are required.' });
  }
  const birthDate = new Date(`${dateOfBirth}T00:00:00Z`);
  const now = new Date();
  const age = now.getUTCFullYear() - birthDate.getUTCFullYear()
    - (now.getUTCMonth() < birthDate.getUTCMonth()
      || (now.getUTCMonth() === birthDate.getUTCMonth() && now.getUTCDate() < birthDate.getUTCDate()) ? 1 : 0);
  if (!Number.isFinite(birthDate.getTime()) || age < 18) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ error: 'You must be at least 18 years old to submit KYC.' });
  }
  const pending = await db.prepare(
    "SELECT id FROM kyc_submissions WHERE tenant_id = ? AND user_id = ? AND status = 'pending'"
  ).get(req.tenant.id, req.user.id);
  if (pending) {
    fs.unlinkSync(req.file.path);
    return res.status(409).json({ error: 'A KYC review is already pending.' });
  }
  try {
    const now = Date.now();
    await db.prepare(
      `INSERT INTO kyc_submissions
        (tenant_id, user_id, document_path, document_type, full_name, date_of_birth,
         original_filename, mime_type, file_size, consent_at, retention_until,
         status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    ).run(
      req.tenant.id,
      req.user.id,
      req.file.filename,
      documentType,
      fullName,
      dateOfBirth,
      req.file.originalname,
      req.file.mimetype,
      req.file.size,
      now,
      now + kycRetentionDays * 24 * 60 * 60 * 1000,
      now
    );
    await db.prepare("UPDATE users SET kyc_status = 'pending' WHERE id = ?").run(req.user.id);
    res.status(201).json({ status: 'pending' });
  } catch (error) {
    fs.unlinkSync(req.file.path);
    throw error;
  }
});

async function cleanupExpiredKyc() {
  const expired = await db.prepare(
    `SELECT id, document_path FROM kyc_submissions
     WHERE deleted_at IS NULL AND retention_until IS NOT NULL AND retention_until < ?`
  ).all(Date.now());
  for (const submission of expired) {
    const filePath = path.resolve(kycUploadsDir, submission.document_path);
    if (filePath.startsWith(`${kycUploadsDir}${path.sep}`) && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    await db.prepare(
      "UPDATE kyc_submissions SET document_path = 'deleted', deleted_at = ? WHERE id = ?"
    ).run(Date.now(), submission.id);
  }
}

router.post('/admin/kyc/:id/review', requireAdmin, async (req, res) => {
  const status = req.body?.status;
  if (!['verified', 'rejected'].includes(status)) return res.status(400).json({ error: 'Invalid KYC status.' });
  if (status === 'rejected' && !req.body?.reason) return res.status(400).json({ error: 'A rejection reason is required.' });
  const submission = await db.prepare('SELECT * FROM kyc_submissions WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, req.tenant.id);
  if (!submission) return res.status(404).json({ error: 'KYC submission not found.' });
  await db.transaction(async () => {
    await db.prepare(
      'UPDATE kyc_submissions SET status = ?, rejection_reason = ?, reviewed_at = ? WHERE id = ?'
    ).run(status, status === 'rejected' ? req.body.reason : null, Date.now(), submission.id);
    await db.prepare('UPDATE users SET kyc_status = ? WHERE id = ?').run(status, submission.user_id);
    await auditInsert(db, req.user.id, req.tenant.id, 'kyc.review', 'kyc_submission', submission.id, { status });
  });
  res.json({ ok: true });
});

router.get('/admin/kyc', requireAdmin, async (req, res) => {
  const submissions = await db.prepare(
    `SELECT k.*, u.email AS user_email FROM kyc_submissions k
     JOIN users u ON u.id = k.user_id
     WHERE k.tenant_id = ? ORDER BY k.created_at DESC`
  ).all(req.tenant.id);
  res.json({ submissions });
});

router.get('/admin/kyc/:id/document', requireAdmin, async (req, res) => {
  const submission = await db.prepare(
    'SELECT * FROM kyc_submissions WHERE id = ? AND tenant_id = ?'
  ).get(req.params.id, req.tenant.id);
  if (!submission) return res.status(404).json({ error: 'KYC submission not found.' });
  const filePath = path.resolve(kycUploadsDir, submission.document_path);
  if (!filePath.startsWith(`${kycUploadsDir}${path.sep}`) || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'KYC document not found.' });
  }
  const safeName = String(submission.original_filename || 'kyc-document')
    .replace(/[\r\n"]/g, '');
  res.set({
    'Cache-Control': 'private, no-store',
    'Content-Disposition': `inline; filename="${safeName}"`,
    'X-Content-Type-Options': 'nosniff',
  });
  res.sendFile(filePath);
});

router.post('/withdrawals', requireAuth, async (req, res) => {
  const amount = Number(req.body?.amount);
  if (!Number.isSafeInteger(amount) || amount < minor('MIN_WITHDRAWAL_MINOR', 100)) {
    return res.status(400).json({ error: 'Withdrawal amount is below the configured minimum.' });
  }
  const result = await db.transaction(async () => {
    const user = await db.prepare('SELECT * FROM users WHERE id = ? AND tenant_id = ? FOR UPDATE')
      .get(req.user.id, req.tenant.id);
    if (!user || user.status !== 'active') {
      const error = new Error('An active account is required.');
      error.status = 403;
      throw error;
    }
    if (user.kyc_status !== 'verified') {
      const error = new Error('KYC verification is required.');
      error.status = 403;
      throw error;
    }
    if (amount > user.balance) {
      const error = new Error('Insufficient balance.');
      error.status = 400;
      throw error;
    }
    const pending = await db.prepare(
      "SELECT id FROM withdrawals WHERE user_id = ? AND status = 'pending'"
    ).get(user.id);
    if (pending) {
      const error = new Error('A withdrawal is already pending.');
      error.status = 409;
      throw error;
    }
    const reference = `wd_${crypto.randomBytes(8).toString('hex')}`;
    const created = await db.prepare(
      `INSERT INTO withdrawals (tenant_id, user_id, amount, currency, reference, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?)`
    ).run(req.tenant.id, user.id, amount, currency(), reference, Date.now());
    const id = Number(created.lastInsertRowid);
    const balanceAfter = user.balance - amount;
    await db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, user.id);
    await ledgerInsert(db, {
      tenantId: req.tenant.id,
      userId: user.id,
      type: 'withdrawal_hold',
      amount: -amount,
      balanceAfter,
      reference: `withdraw:${id}`,
      metadata: { withdrawalId: id },
    });
    return { id, reference };
  });
  res.status(201).json(result);
});

router.post('/admin/withdrawals/:id/approve', requireAdmin, async (req, res) => {
  const withdrawal = await db.prepare('SELECT * FROM withdrawals WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, req.tenant.id);
  if (!withdrawal || withdrawal.status !== 'pending') return res.status(404).json({ error: 'Pending withdrawal not found.' });
  try {
    const transfer = await paystack.createTransfer({
      amount: withdrawal.amount,
      currency: withdrawal.currency,
      reference: withdrawal.reference,
      recipientCode: req.body?.recipientCode,
    });

    await db.prepare("UPDATE withdrawals SET status = 'paid', transfer_code = ?, completed_at = ? WHERE id = ?")
      .run(transfer.transfer_code || null, Date.now(), withdrawal.id);
    await auditInsert(db, req.user.id, req.tenant.id, 'withdrawal.paid', 'withdrawal', withdrawal.id, {});
    res.json({ status: 'paid' });
  } catch (error) {
    await db.transaction(async () => {
      const user = await db.prepare('SELECT balance FROM users WHERE id = ? FOR UPDATE').get(withdrawal.user_id);
      const balanceAfter = user.balance + withdrawal.amount;
      await db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, withdrawal.user_id);
      await ledgerInsert(db, {
        tenantId: req.tenant.id,
        userId: withdrawal.user_id,
        type: 'withdrawal_refund',
        amount: withdrawal.amount,
        balanceAfter,
        reference: `withdraw_refund:${withdrawal.id}`,
        metadata: { reason: error.message },
      });
      await db.prepare("UPDATE withdrawals SET status = 'failed', completed_at = ? WHERE id = ?")
        .run(Date.now(), withdrawal.id);
    });
    res.status(502).json({ error: 'Transfer failed; withdrawal hold was refunded.' });
  }
});

router.get('/admin/withdrawals', requireAdmin, async (req, res) => {
  const withdrawals = await db.prepare(
    `SELECT w.*, u.email AS user_email FROM withdrawals w
     JOIN users u ON u.id = w.user_id
     WHERE w.tenant_id = ? ORDER BY w.created_at DESC`
  ).all(req.tenant.id);
  res.json({ withdrawals });
});

router.post('/admin/withdrawals/:id/reject', requireAdmin, async (req, res) => {
  const withdrawal = await db.prepare('SELECT * FROM withdrawals WHERE id = ? AND tenant_id = ?')
    .get(req.params.id, req.tenant.id);
  if (!withdrawal || withdrawal.status !== 'pending') return res.status(404).json({ error: 'Pending withdrawal not found.' });
  await db.transaction(async () => {
    const user = await db.prepare('SELECT balance FROM users WHERE id = ? FOR UPDATE').get(withdrawal.user_id);
    const balanceAfter = user.balance + withdrawal.amount;
    await db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(balanceAfter, withdrawal.user_id);
    await ledgerInsert(db, {
      tenantId: req.tenant.id,
      userId: withdrawal.user_id,
      type: 'withdrawal_refund',
      amount: withdrawal.amount,
      balanceAfter,
      reference: `withdraw_refund:${withdrawal.id}`,
      metadata: { reason: req.body?.reason || 'Rejected by admin' },
    });
    await db.prepare("UPDATE withdrawals SET status = 'failed', completed_at = ? WHERE id = ?")
      .run(Date.now(), withdrawal.id);
    await auditInsert(db, req.user.id, req.tenant.id, 'withdrawal.rejected', 'withdrawal', withdrawal.id, {});
  });
  res.json({ status: 'failed' });
});

router.get('/admin/payments', requireAdmin, async (req, res) => {
  const payments = await db.prepare(
    'SELECT * FROM payment_events WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 200'
  ).all(req.tenant.id);
  res.json({ payments });
});

router.get('/admin/audit', requireAdmin, async (req, res) => {
  const logs = await db.prepare(
    'SELECT * FROM audit_logs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 200'
  ).all(req.tenant.id);
  res.json({ logs });
});

module.exports = router;
module.exports.fulfillPayment = fulfillPayment;
module.exports.cleanupExpiredKyc = cleanupExpiredKyc;
module.exports.syncMatchSimulation = syncMatchSimulation;
