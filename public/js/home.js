document.addEventListener('DOMContentLoaded', async () => {
  await SS.init();
  const selections = new Map();
  const featured = document.getElementById('featured-matches');
  const hero = document.getElementById('hero-matches');

  function odds(value) {
    return (Number(value) / 100).toFixed(2);
  }

  function renderSlip() {
    const rows = [...selections.values()];
    document.getElementById('slip-count').textContent = rows.length;
    document.getElementById('home-slip-selections').innerHTML = rows.length
      ? rows.map((row) => `<div class="d-flex justify-content-between border-bottom py-2">
          <span>${SS.esc(row.home)} v ${SS.esc(row.away)}<small class="d-block text-secondary">${row.label}</small></span>
          <strong>${odds(row.odds)}</strong>
        </div>`).join('')
      : 'Choose a selection from a match.';
    const product = rows.reduce((total, row) => total * row.odds, 1);
    const stake = Number(document.getElementById('home-stake').value) || 0;
    document.getElementById('home-total-odds').textContent = rows.length
      ? (product / (100 ** rows.length)).toFixed(2)
      : '—';
    document.getElementById('home-potential-win').textContent = rows.length
      ? Math.floor(stake * product / (100 ** rows.length)).toLocaleString()
      : '—';
  }

  function matchCard(match) {
    return `<div class="card ss-match-card mb-2">
      <div class="card-body">
        <div class="d-flex justify-content-between small text-secondary mb-2">
          <span>${SS.esc(match.status)}</span><span>${new Date(match.kickoff_at).toLocaleString()}</span>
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
          ? `<div class="small text-secondary mb-2">${match.home_goals}-${match.away_goals} · ${match.minute}' · Corners ${match.home_corners}-${match.away_corners} · ${SS.esc(match.activity || '')}</div>`
          : ''}
        <div class="row g-2">
          ${[['home', '1', match.home_odds], ['draw', 'X', match.draw_odds], ['away', '2', match.away_odds]]
            .map(([selection, label, value]) => `<div class="col">
              <button class="btn btn-outline-success w-100" data-match="${match.id}" data-selection="${selection}" data-odds="${value}">
                ${label} <strong>${odds(value)}</strong>
              </button>
            </div>`).join('')}
        </div>
      </div>
    </div>`;
  }

  try {
    const { matches } = await SS.api('/api/matches');
    const openMatches = matches.filter((match) => match.status !== 'finished');
    hero.innerHTML = openMatches.slice(0, 3).map((match) => `
      <div class="d-flex justify-content-between align-items-center border-bottom py-2">
        <span>${SS.esc(match.home_team)}<small class="d-block text-secondary">${SS.esc(match.away_team)}</small></span>
        <strong>${match.status === 'live' ? `${match.home_goals}-${match.away_goals}` : 'Upcoming'}</strong>
      </div>`).join('')
      || '<p class="small text-secondary mb-0">No admin-created matches yet.</p>';
    featured.innerHTML = openMatches.slice(0, 4).map(matchCard).join('')
      || '<div class="alert alert-secondary">No open matches yet. The administrator can create them from the Admin page.</div>';
    featured.querySelectorAll('[data-match]').forEach((button) => {
      button.addEventListener('click', () => {
        const match = openMatches.find((item) => item.id === Number(button.dataset.match));
        const selection = button.dataset.selection;
        selections.set(match.id, {
          matchId: match.id,
          home: match.home_team,
          away: match.away_team,
          selection,
          label: selection === 'home' ? '1' : selection === 'draw' ? 'X' : '2',
          odds: Number(button.dataset.odds),
        });
        renderSlip();
      });
    });
  } catch (err) {
    featured.innerHTML = `<div class="alert alert-danger">${SS.esc(err.message)}</div>`;
  }

  document.getElementById('home-stake').addEventListener('input', renderSlip);
  document.getElementById('home-place-bet').addEventListener('click', async () => {
    const message = document.getElementById('home-bet-message');
    try {
      const result = await SS.api('/api/bets', {
        method: 'POST',
        body: {
          stake: Number(document.getElementById('home-stake').value),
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
});
