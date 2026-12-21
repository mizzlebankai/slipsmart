const express = require('express');
const { getLiveFixtures, getTodayFixtures, getFixtureDetail } = require('../services/apisports');
const footballData = require('../services/football-data');
const footballProvider = require('../services/footballProvider');

const router = express.Router();

router.get('/live', async (req, res) => {
  try {
    res.json(await footballProvider.getLiveMatches({
      tenantId: req.tenant.id,
      force: req.query.refresh === '1',
    }));
  } catch (err) {
    res.status(err.status || 502).json({ error: `Could not load live matches: ${err.message}` });
  }
});

router.get('/today', async (req, res) => {
  try {
    res.json(await getTodayFixtures());
  } catch (err) {
    res.status(502).json({ error: `Could not load today's matches: ${err.message}` });
  }
});

router.get('/sources/:tab', async (req, res) => {
  if (!['live', 'today'].includes(req.params.tab)) return res.status(400).json({ error: 'Invalid matches tab.' });
  const force = req.query.refresh === '1';
  const primary = req.params.tab === 'live'
    ? () => footballProvider.getLiveMatches({ tenantId: req.tenant.id, force })
    : () => getTodayFixtures(force);
  const secondary = req.params.tab === 'live'
    ? async () => {
      const live = await footballData.getLiveFixtures();
      if (live.matches.length) return live;
      const today = await footballData.getTodayFixtures();
      return { ...today, fallback: 'today' };
    }
    : () => footballData.getTodayFixtures();
  const results = await Promise.allSettled([primary(force), secondary()]);
  res.json({ sources: results.map((result, index) => ({
    source: index === 0 ? 'Live feed' : 'Backup live feed',
    configured: index === 0
      ? Boolean(process.env.APIFOOTBALL_KEY || process.env.APISPORTS_KEY)
      : footballData.isConfigured(),
    data: result.status === 'fulfilled'
      ? result.value
      : { matches: [], unavailable: true, error: process.env.NODE_ENV === 'development' ? result.reason.message : undefined },
  })) });
});

router.get('/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid fixture id.' });
  try {
    res.json(await getFixtureDetail(id));
  } catch (err) {
    res.status(err.status || 502).json({ error: `Could not load fixture: ${err.message}` });
  }
});

module.exports = router;
