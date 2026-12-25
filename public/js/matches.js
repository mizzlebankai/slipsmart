document.addEventListener('DOMContentLoaded', async () => {
  await SS.init();
  const list = document.getElementById('match-list');
  const selections = new Map();

  function oddsLabel(value) {
    return (value / 100).toFixed(2);
  }

  function renderSlip() {
    const rows = [...selections.values()];
    document.getElementById('bet-selections').innerHTML = rows.length
      ? rows.map((leg) => `<div class="d-flex justify-content-between border-bottom py-2">
          <span>${SS.esc(leg.home)} v ${SS.esc(leg.away)}<br><small>${SS.esc(leg.label)}</small></span>
          <strong>${oddsLabel(leg.odds)}</strong>
        </div>`).join('')
      : 'Select 1, X or 2 to add a leg.';
    const product = rows.reduce((value, leg) => value * leg.odds, 1);
    const total = rows.length ? product / (100 ** rows.length) : 0;
    document.getElementById('total-odds').textContent = rows.length ? total.toFixed(2) : '—';
    const stake = Number(document.getElementById('stake').value) || 0;
    document.getElementById('potential-win').textContent = rows.length
      ? Math.floor(stake * product / (100 ** rows.length)).toLocaleString()
      : '—';
  }

  function eventIcon(type) {
    return {
      Goal: '⚽',
      Corner: '↗',
      'Yellow card': '■',
      Shot: '◉',
      Save: '◆',
      Foul: '×',
      Injury: '+',
    }[type] || '•';
  }

  function formatCountdown(milliseconds) {
    const seconds = Math.max(0, Math.ceil(Number(milliseconds) / 1000));
    const minutes = Math.floor(seconds / 60);
    return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
  }

  function renderLiveSimulation(match) {
    const events = Array.isArray(match.events) ? match.events : [];
    const occurred = events.filter((event) => event.occurred);
    const recent = occurred.slice(-5).reverse();
    const homePossession = Number(match.home_possession) || 50;
    const awayPossession = 100 - homePossession;
    const markers = occurred.map((event) => {
      const x = Math.max(4, Math.min(96, Number(event.x) || 50));
      const y = Math.max(4, Math.min(96, Number(event.y) || 50));
      return `<span class="ss-field-marker ss-field-marker-${SS.esc(event.team)}"
        style="left:${x}%;top:${y}%"
        title="${event.minute}' ${SS.esc(event.detail || event.type)}">${eventIcon(event.type)}</span>`;
    }).join('');
    const tracker = recent.length
      ? recent.map((event) => `
          <div class="d-flex align-items-center gap-2 py-1 border-bottom">
            <span class="ss-event-icon">${eventIcon(event.type)}</span>
            <span class="small fw-bold">${event.minute}'</span>
            <span class="small">${SS.esc(event.detail || event.type)}</span>
            <span class="small text-secondary ms-auto">${event.team === 'home'
              ? SS.esc(match.home_team)
              : SS.esc(match.away_team)}</span>
          </div>`).join('')
      : '<div class="small text-secondary">Waiting for the first simulated event…</div>';

    return `
      <div class="ss-live-simulation mt-3">
        <div class="d-flex justify-content-between align-items-center mb-2">
          <span class="small fw-bold"><span class="ss-live-dot"></span>LIVE · ${match.minute}'</span>
          <span class="badge text-bg-danger">Ends in ${formatCountdown(match.countdownMs)}</span>
        </div>
        <div class="d-flex justify-content-between align-items-center gap-3 mb-2">
          <strong>${SS.esc(match.home_team)}</strong>
          <span class="ss-live-score">${match.home_goals}-${match.away_goals}</span>
          <strong>${SS.esc(match.away_team)}</strong>
        </div>
        <div class="small text-secondary text-center mb-2">${SS.esc(match.activity || 'Match in progress')}</div>
        <div class="d-flex justify-content-between small mb-1">
          <span>Possession ${homePossession}%</span><span>${awayPossession}%</span>
        </div>
        <div class="ss-possession-bar mb-3"><span style="width:${homePossession}%"></span></div>
        <div class="ss-live-field" aria-label="Live simulated match field">
          <div class="ss-field-half-line"></div>
          <div class="ss-field-center-circle"></div>
          <div class="ss-field-box ss-field-box-home"></div>
          <div class="ss-field-box ss-field-box-away"></div>
          ${markers}
        </div>
        <div class="mt-3">
          <div class="small fw-bold mb-1">Match event tracker</div>
          ${tracker}
        </div>
      </div>`;
  }

  function renderMatches(matches) {
    list.innerHTML = matches.length
      ? matches.map((match) => `
        <div class="card mb-2 ss-match-card" data-stats="${match.id}"><div class="card-body">
          <div class="d-flex justify-content-between small text-secondary mb-2">
            <span>${match.status}</span><span>${new Date(match.kickoff_at).toLocaleString()}</span>
          </div>
          <div class="d-flex align-items-center justify-content-between gap-2 mb-3">
            <span class="d-flex align-items-center gap-2">
              ${match.home_team_logo ? `<img src="${SS.esc(match.home_team_logo)}" alt="" class="ss-team-logo">` : ''}
              <strong>${SS.esc(match.home_team)}</strong>
            </span>
            <span class="text-secondary">v</span>
            <span class="d-flex align-items-center gap-2">
              <strong>${SS.esc(match.away_team)}</strong>
              ${match.away_team_logo ? `<img src="${SS.esc(match.away_team_logo)}" alt="" class="ss-team-logo">` : ''}
            </span>
          </div>
          ${match.status === 'live'
            ? renderLiveSimulation(match)
            : match.status === 'finished'
              ? `<div class="small text-secondary mb-2">${match.home_goals}-${match.away_goals} · ${match.minute}' · Corners ${match.home_corners}-${match.away_corners} · ${SS.esc(match.activity || '')}</div>`
              : ''}
          <div class="row g-2">
            ${[['home', '1', match.home_odds], ['draw', 'X', match.draw_odds], ['away', '2', match.away_odds]]
              .map(([selection, label, odds]) => `
                <div class="col"><button class="btn btn-outline-success w-100" data-match="${match.id}" data-selection="${selection}" data-odds="${odds}">
                  ${label} <strong>${oddsLabel(odds)}</strong>
                </button></div>`).join('')}
            <div class="col"><a href="match-stats.html?id=${match.id}" class="btn btn-outline-secondary w-100">View statistics</a></div>
          </div>
        </div></div>`).join('')
      : '<div class="alert alert-secondary">No matches have been added by the administrator yet.</div>';
    list.querySelectorAll('[data-match]').forEach((button) => {
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        const match = matches.find((item) => item.id === Number(button.dataset.match));
        const selection = button.dataset.selection;
        const label = selection === 'home' ? '1' : selection === 'draw' ? 'X' : '2';
        selections.set(match.id, {
          matchId: match.id,
          home: match.home_team,
          away: match.away_team,
          selection,
          label,
          odds: Number(button.dataset.odds),
        });
        renderSlip();
      });
    });
    list.querySelectorAll('[data-stats]').forEach((card) => {
      card.addEventListener('click', (event) => {
        if (event.target.closest('button, a')) return;
        location.href = `match-stats.html?id=${card.dataset.stats}`;
      });
    });
  }

  async function load() {
    list.innerHTML = '<p class="text-secondary">Loading matches…</p>';
    try {
      const { matches } = await SS.api('/api/matches');
      renderMatches(matches);
    } catch (err) {
      list.innerHTML = `<div class="alert alert-danger">${SS.esc(err.message)}</div>`;
    }
  }

  async function refreshMarkets() {
    try {
      const { matches } = await SS.api('/api/matches');
      renderMatches(matches);
    } catch (err) {
      list.innerHTML = `<div class="alert alert-danger">${SS.esc(err.message)}</div>`;
    }
  }

  document.getElementById('stake').addEventListener('input', renderSlip);
  document.getElementById('refresh').addEventListener('click', load);
  document.getElementById('place-bet').addEventListener('click', async () => {
    const message = document.getElementById('bet-message');
    try {
      const result = await SS.api('/api/bets', {
        method: 'POST',
        body: {
          stake: Number(document.getElementById('stake').value),
          legs: [...selections.values()].map(({ matchId, selection }) => ({ matchId, selection })),
        },
      });
      message.textContent = `Bet #${result.id} placed. Potential win ${result.potentialPayout}.`;
      selections.clear();
      renderSlip();
    } catch (err) {
      message.textContent = err.message;
    }
  });
  document.getElementById('save-code').addEventListener('click', async () => {
    const message = document.getElementById('bet-message');
    try {
      const result = await SS.api('/api/booking-codes', {
        method: 'POST',
        body: { legs: [...selections.values()].map(({ matchId, selection }) => ({ matchId, selection })) },
      });
      message.textContent = `Booking code: ${result.code}`;
    } catch (err) {
      message.textContent = err.message;
    }
  });

  await load();
  setInterval(refreshMarkets, 1000);
});
