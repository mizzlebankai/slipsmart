document.addEventListener('DOMContentLoaded', async () => {
  await SS.init();
  const params = new URLSearchParams(window.location.search);
  const matchId = Number(params.get('id'));
  const loading = document.getElementById('stats-loading');
  const content = document.getElementById('stats-content');
  const error = document.getElementById('stats-error');

  function eventIcon(type) {
    return {
      Goal: '⚽', Corner: '↗', 'Yellow card': '■', 'Red card': '✖', Shot: '◉',
      Save: '◆', Foul: '×', Injury: '+', Penalty: '🎯', 'Own goal': '🫣',
    }[type] || '•';
  }

  async function load() {
    if (!Number.isInteger(matchId) || matchId < 1) {
      error.textContent = 'Invalid match id.'; error.classList.remove('d-none'); return;
    }
    try {
      const { match } = await SS.api(`/api/matches/${matchId}/stats`);
      loading.classList.add('d-none');
      content.classList.remove('d-none');
      render(match);
    } catch (err) {
      loading.classList.add('d-none');
      error.textContent = err.message || 'Could not load match statistics.';
      error.classList.remove('d-none');
    }
  }

  function render(match) {
    const events = Array.isArray(match.events) ? match.events : [];
    const goals = events.filter((e) => e.type === 'Goal').sort((a, b) => a.minute - b.minute);
    const homePossession = Number(match.home_possession) || 50;
    const awayPossession = 100 - homePossession;
    const statusLabel = {
      scheduled: 'Scheduled', live: 'Live', finished: 'Finished',
    }[match.status] || match.status;
    const minutesPlayed = match.status === 'finished' ? 90 : match.minute;

    document.title = `${match.home_team} v ${match.away_team} · SlipSmart`;
    content.innerHTML = `
      <div class="row g-3">
        <div class="col-lg-8">
          <div class="card mb-3">
            <div class="card-body">
              <div class="d-flex justify-content-between align-items-start mb-2">
                <div>
                  <h5 class="mb-1">${SS.esc(match.home_team)} <span class="badge text-bg-${match.status === 'live' ? 'danger' : match.status === 'finished' ? 'success' : 'secondary'}">${statusLabel}</span></h5>
                  <div class="small text-secondary">${SS.esc(match.league || '')} · ${match.kickoff_at ? new Date(match.kickoff_at).toLocaleString() : '—'}</div>
                </div>
                <div class="text-end">
                  <div class="display-4 fw-bold mb-1">${match.home_goals}-${match.away_goals}</div>
                  <div class="small text-secondary">${minutesPlayed}' · ${SS.esc(match.activity || '')}</div>
                </div>
              </div>
              <div class="d-flex align-items-center gap-2 mt-3">
                <span class="d-flex align-items-center gap-2 flex-1 justify-content-end">
                  ${match.home_team_logo ? `<img src="${SS.esc(match.home_team_logo)}" alt="" class="ss-team-logo" style="width:32px;height:32px;">` : ''}
                  <strong class="text-end">${SS.esc(match.home_team)}</strong>
                </span>
                <span class="text-muted">v</span>
                <span class="d-flex align-items-center gap-2 flex-1 justify-content-start">
                  <strong>${SS.esc(match.away_team)}</strong>
                  ${match.away_team_logo ? `<img src="${SS.esc(match.away_team_logo)}" alt="" class="ss-team-logo" style="width:32px;height:32px;">` : ''}
                </span>
              </div>
            </div>
          </div>

          <div class="card mb-3">
            <div class="card-header"><strong>Match statistics</strong></div>
            <div class="card-body">
              <div class="table-responsive">
                <table class="table table-sm align-middle">
                  <tbody>
                    <tr><td>Goals</td><td class="text-end fw-bold">${match.home_goals}</td><td class="text-center fw-bold">-</td><td class="fw-bold">${match.away_goals}</td></tr>
                    <tr><td>Corners</td><td class="text-end fw-bold">${match.home_corners}</td><td class="text-center fw-bold">-</td><td class="fw-bold">${match.away_corners}</td></tr>
                    <tr><td>Possession</td><td class="text-end fw-bold">${homePossession}%</td><td class="text-center fw-bold">-</td><td class="fw-bold">${awayPossession}%</td></tr>
                    <tr><td>Minute</td><td class="text-end fw-bold">${minutesPlayed}'</td><td class="text-center fw-bold">-</td><td class="fw-bold">${match.status === 'finished' ? "Full time" : match.minute + "'"}</td></tr>
                  </tbody>
                </table>
              </div>
              <div class="d-flex justify-content-between small mt-2">
                <span>Possession</span>
                <div class="ss-possession-bar" style="flex:1;height:10px;background:#e9ecef;border-radius:5px;overflow:hidden;">
                  <div style="width:${homePossession}%;height:100%;background:#0d6efd;"></div>
                  <div style="width:${awayPossession}%;height:100%;background:#dc3545;"></div>
                </div>
              </div>
            </div>
          </div>

          <div class="card mb-3">
            <div class="card-header d-flex justify-content-between align-items-center">
              <strong>Event tracker</strong>
              <span class="badge text-bg-secondary">${events.length} events</span>
            </div>
            <div class="card-body p-0">
              <div class="list-group list-group-flush">
                ${events.length
                  ? events.map((event) => `
                      <div class="list-group-item d-flex justify-content-between align-items-center py-2">
                        <div class="d-flex align-items-center gap-2">
                          <span class="ss-event-icon">${eventIcon(event.type)}</span>
                          <div>
                            <div class="small fw-bold">${event.minute}'${event.extra !== null && event.extra !== undefined ? '+' + event.extra : ''}</div>
                            <div class="small text-secondary">${SS.esc(event.detail || event.type)}</div>
                          </div>
                        </div>
                        <div class="text-end">
                          <span class="badge text-bg-${event.team === 'home' ? 'primary' : 'danger'} small">
                            ${event.team === 'home' ? SS.esc(match.home_team) : SS.esc(match.away_team)}
                          </span>
                          ${event.playerName ? `<div class="small text-secondary mt-1">${SS.esc(event.playerName)}</div>` : ''}
                        </div>
                      </div>`).join('')
                  : '<div class="list-group-item text-center text-secondary py-3">No events recorded yet.</div>'}
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-header"><strong>Simulated field</strong></div>
            <div class="card-body">
              <div class="ss-live-field" aria-label="Match field">
                <div class="ss-field-half-line"></div>
                <div class="ss-field-center-circle"></div>
                <div class="ss-field-box ss-field-box-home"></div>
                <div class="ss-field-box ss-field-box-away"></div>
                ${events.map((event) => {
                  const x = Math.max(4, Math.min(96, Number(event.x) || 50));
                  const y = Math.max(4, Math.min(96, Number(event.y) || 50));
                  return `<span class="ss-field-marker ss-field-marker-${SS.esc(event.team)}"
                    style="left:${x}%;top:${y}%"
                    title="${event.minute}' ${SS.esc(event.detail || event.type)}">${eventIcon(event.type)}</span>`;
                }).join('')}
              </div>
            </div>
          </div>
        </div>

        <div class="col-lg-4">
          <div class="card sticky-top" style="top:5rem">
            <div class="card-header"><strong>Match info</strong></div>
            <div class="card-body">
              <table class="table table-sm border-0">
                <tbody>
                  <tr><td class="text-secondary">Home team</td><td>${SS.esc(match.home_team)}</td></tr>
                  <tr><td class="text-secondary">Away team</td><td>${SS.esc(match.away_team)}</td></tr>
                  <tr><td class="text-secondary">League</td><td>${SS.esc(match.league || '—')}</td></tr>
                  <tr><td class="text-secondary">Status</td><td><span class="badge text-bg-${match.status === 'live' ? 'danger' : match.status === 'finished' ? 'success' : 'secondary'}">${statusLabel}</span></td></tr>
                  <tr><td class="text-secondary">Kickoff</td><td>${match.kickoff_at ? new Date(match.kickoff_at).toLocaleString() : '—'}</td></tr>
                  <tr><td class="text-secondary">Home odds</td><td>${(match.home_odds / 100).toFixed(2)}</td></tr>
                  <tr><td class="text-secondary">Draw odds</td><td>${(match.draw_odds / 100).toFixed(2)}</td></tr>
                  <tr><td class="text-secondary">Away odds</td><td>${(match.away_odds / 100).toFixed(2)}</td></tr>
                  <tr><td class="text-secondary">Result</td><td>${match.result ? match.result.charAt(0).toUpperCase() + match.result.slice(1) : '—'}</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  load();
});
