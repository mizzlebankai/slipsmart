document.addEventListener('DOMContentLoaded', async () => {
  await SS.init();
  const grid = document.getElementById('slip-grid');
  if (!SS.me) {
    grid.innerHTML = '<div class="alert alert-warning">Log in to view your bets.</div>';
    return;
  }
  try {
    const { bets } = await SS.api('/api/bets/mine');
    grid.innerHTML = bets.length
      ? bets.map((bet) => `
        <div class="col-md-6">
          <div class="card h-100"><div class="card-body">
            <div class="d-flex justify-content-between mb-2">
              <strong>Bet #${bet.id}</strong>
              <span class="badge ${bet.status === 'won' ? 'text-bg-success' : bet.status === 'lost' ? 'text-bg-danger' : 'text-bg-warning'}">${bet.status}</span>
            </div>
            ${bet.legs.map((leg) => `<div class="d-flex justify-content-between small border-bottom py-1">
              <span>${SS.esc(leg.home_team)} v ${SS.esc(leg.away_team)} · ${SS.esc(leg.selection)}</span>
              <span>${(leg.odds / 100).toFixed(2)} · ${leg.status}</span>
            </div>`).join('')}
            <div class="d-flex justify-content-between mt-3"><span>Stake</span><strong>${bet.stake}</strong></div>
            <div class="d-flex justify-content-between"><span>Potential win</span><strong>${bet.potential_payout}</strong></div>
          </div></div>
        </div>`).join('')
      : '<div class="alert alert-secondary">No bets yet.</div>';
  } catch (err) {
    grid.innerHTML = `<div class="alert alert-danger">${SS.esc(err.message)}</div>`;
  }
});
