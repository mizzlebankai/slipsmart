document.addEventListener('DOMContentLoaded', async () => {
  await SS.init();
  if (!SS.me || !SS.me.is_admin) {
    document.getElementById('admin-denied').classList.remove('d-none');
    return;
  }
  document.getElementById('admin-app').classList.remove('d-none');
  const message = document.getElementById('admin-message');
  const leagueSelect = document.getElementById('league');
  const homeSelect = document.getElementById('home-team');
  const awaySelect = document.getElementById('away-team');
  const leagueNameInput = document.getElementById('league-name');
  const dataStatus = document.getElementById('data-status');
  function show(text) {
    message.textContent = text;
    message.classList.remove('d-none');
  }

  let leagues = [];
  let playersByTeam = new Map();
  let teamById = new Map();
  let matchTeams = new Map();

  async function searchLeagues(query) {
    const search = query.trim();
    if (search.length < 2) {
      dataStatus.textContent = 'Enter at least two characters to search for a league.';
      dataStatus.className = 'small mt-2 text-warning';
      return;
    }

    leagueSelect.disabled = true;
    leagueSelect.innerHTML = '<option value="">Searching leagues…</option>';
    homeSelect.disabled = true;
    awaySelect.disabled = true;
    homeSelect.innerHTML = '<option value="">Select home team</option>';
    awaySelect.innerHTML = '<option value="">Select away team</option>';
    document.getElementById('home-team-preview').textContent = 'Home emblem';
    document.getElementById('away-team-preview').textContent = 'Away emblem';
    teamById.clear();
    playersByTeam.clear();

    let data;
    try {
      data = await SS.api(`/api/matches/leagues/search?q=${encodeURIComponent(search)}`);
    } catch (error) {
      leagues = [];
      leagueSelect.innerHTML = '<option value="">League search failed</option>';
      dataStatus.textContent = error.message;
      dataStatus.className = 'small mt-2 text-danger';
      return;
    }
    leagues = data.leagues || [];
    leagueSelect.innerHTML = `<option value="">${leagues.length ? 'Choose league and country' : 'No matching leagues found'}</option>` +
      leagues.map((l) => `<option value="${SS.esc(l.id)}">${SS.esc(l.name)} (${SS.esc(l.country)})</option>`).join('');
    leagueSelect.disabled = leagues.length === 0;
    if (leagues.length === 1) {
      leagueSelect.value = String(leagues[0].id);
      leagueNameInput.value = leagues[0].name;
      await loadTeamsForLeague(leagueSelect.value);
      return;
    }
    dataStatus.textContent = leagues.length
      ? `${data.source || 'Football providers'} · ${leagues.length === 50 ? 'Showing the first 50' : `Found ${leagues.length}`} matches. Choose the correct country.`
      : `No leagues matched "${search}". Try another name.`;
    dataStatus.className = `small mt-2 ${leagues.length ? 'text-secondary' : 'text-warning'}`;
  }

  async function loadTeamsForLeague(leagueId) {
    homeSelect.disabled = true; awaySelect.disabled = true;
    homeSelect.innerHTML = '<option value="">Loading teams…</option>';
    awaySelect.innerHTML = '<option value="">Loading teams…</option>';
    let data;
    try {
      data = await SS.api(`/api/matches/teams?leagueId=${encodeURIComponent(leagueId)}`);
    } catch (error) {
      homeSelect.innerHTML = '<option value="">Team data unavailable</option>';
      awaySelect.innerHTML = '<option value="">Team data unavailable</option>';
      dataStatus.textContent = error.message;
      dataStatus.className = 'small mt-2 text-danger';
      return;
    }
    const teams = data.teams || [];
    teamById.clear();
    for (const t of teams) teamById.set(t.id, t);
    const options = teams.map((t) => `<option value="${SS.esc(t.id)}">${SS.esc(t.name)}</option>`).join('');
    homeSelect.innerHTML = '<option value="">Select home team</option>' + options;
    awaySelect.innerHTML = '<option value="">Select away team</option>' + options;
    homeSelect.disabled = teams.length === 0;
    awaySelect.disabled = teams.length === 0;
    leagueNameInput.value = data.league?.name || leagues.find((l) => l.id === leagueId)?.name || '';
    dataStatus.textContent = `${data.source || 'Football providers'} · ${teams.length} teams for ${leagueNameInput.value}${data.stale ? ' (cached data)' : ''}.`;
    dataStatus.className = teams.length ? 'small mt-2 text-secondary' : 'small mt-2 text-warning';
  }

  async function loadPlayersForTeam(teamId) {
    if (!teamId) return [];
    if (playersByTeam.has(teamId)) return playersByTeam.get(teamId);
    const data = await SS.api(`/api/matches/players?teamId=${encodeURIComponent(teamId)}`);
    const players = data.players || [];
    playersByTeam.set(teamId, players);
    if (!players.length) {
      dataStatus.textContent = `${data.source || 'Provider'} returned no squad; you can still record the goal without selecting a player.`;
      dataStatus.className = 'small mt-2 text-warning';
    }
    return players;
  }

  function renderPreview(selectId, previewId) {
    const select = document.getElementById(selectId);
    const team = teamById.get(select.value);
    document.getElementById(previewId).innerHTML = team
      ? `${team.logo ? `<img src="${SS.esc(team.logo)}" alt="" class="ss-team-logo">` : ''} ${SS.esc(team.name)}`
      : 'Select a team';
  }

  function playerOptions(teamId) {
    const players = playersByTeam.get(teamId) || [];
    return '<option value="">Unlisted player</option>' + players.map((p) =>
      `<option value="${SS.esc(p.id)}">${SS.esc(p.name)} (${SS.esc(p.position)}) #${SS.esc(p.jerseyNumber)}</option>`).join('');
  }

  function eventIcon(type) {
    return {
      Goal: '⚽', Corner: '↗', 'Yellow card': '■', 'Red card': '✖', Shot: '◉',
      Save: '◆', Foul: '×', Injury: '+', Penalty: '🎯', 'Own goal': '🫣',
    }[type] || '•';
  }

  function formatCountdown(ms) {
    const seconds = Math.max(0, Math.ceil(Number(ms) / 1000));
    const minutes = Math.floor(seconds / 60);
    return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
  }

  async function loadMatches() {
    const { matches } = await SS.api('/api/matches');
    matchTeams.clear();
    const byLeague = new Map();
    for (const match of matches) {
      matchTeams.set(String(match.id), {
        home: match.home_team_id === null ? null : String(match.home_team_id),
        away: match.away_team_id === null ? null : String(match.away_team_id),
      });
      const key = match.league || 'Other';
      if (!byLeague.has(key)) byLeague.set(key, []);
      byLeague.get(key).push(match);
    }
    let html = '';
    for (const [league, leagueMatches] of byLeague.entries()) {
      html += `<div class="mb-3"><div class="small fw-bold text-uppercase text-secondary border-bottom pb-1">${SS.esc(league)}</div>`;
      for (const match of leagueMatches) {
        const live = match.status === 'live';
        const finished = match.status === 'finished';
        const homeTeam = teamById.get(match.home_team_id) || {};
        const awayTeam = teamById.get(match.away_team_id) || {};
        const homeLogo = match.home_team_logo || homeTeam.logo || '';
        const awayLogo = match.away_team_logo || awayTeam.logo || '';
        const possession = Number(match.home_possession) || 50;
        html += `
          <div class="card mb-2"><div class="card-body py-2">
            <div class="d-flex justify-content-between small text-secondary mb-1">
              <span>${match.status}</span><span>${match.kickoff_at ? new Date(match.kickoff_at).toLocaleString() : '—'}</span>
            </div>
            <div class="d-flex align-items-center justify-content-between gap-2 mb-1">
              <span class="d-flex align-items-center gap-2">
                ${homeLogo ? `<img src="${SS.esc(homeLogo)}" alt="" class="ss-team-logo">` : ''}
                <strong>${SS.esc(match.home_team)}</strong>
              </span>
              <span class="text-secondary fw-bold">${match.home_goals}-${match.away_goals}</span>
              <span class="d-flex align-items-center gap-2">
                <strong>${SS.esc(match.away_team)}</strong>
                ${awayLogo ? `<img src="${SS.esc(awayLogo)}" alt="" class="ss-team-logo">` : ''}
              </span>
            </div>
            <div class="small text-secondary mb-1">${SS.esc(match.activity || '')} · ${SS.esc(match.scorer || '')} · Possession ${possession}% / ${100 - possession}%</div>
            ${live
              ? `<div class="small text-danger mb-1"><span class="ss-live-dot"></span> LIVE · ${match.minute}' · Ends in ${formatCountdown(match.countdownMs)}</div>`
              : finished
                ? `<div class="small text-success mb-1">Full time · ${match.minute}'</div>`
                : ''}
            <div class="d-flex gap-1 mt-2 flex-wrap align-items-center">
              ${!live && !finished
                ? `<button class="btn btn-sm btn-outline-success" data-start="${match.id}">Start live simulation</button>`
                : ''}
              ${live
                ? `<button class="btn btn-sm btn-outline-primary" data-goals="${match.id}">Add goal</button>`
                : ''}
              ${finished
                ? `<button class="btn btn-sm btn-outline-danger" data-delete="${match.id}">Delete match</button>`
                : ''}
              <a href="match-stats.html?id=${match.id}" class="btn btn-sm btn-outline-secondary">View statistics</a>
            </div>
            ${live
              ? `<div id="goal-controls-${match.id}" class="mt-2 p-2 border rounded bg-light d-none">
                  <div class="small fw-bold mb-1">Add goal event</div>
                  <div class="row g-2">
                    <div class="col-3"><select class="form-select form-select-sm" data-goal-team="${match.id}"><option value="home">${SS.esc(match.home_team)}</option><option value="away">${SS.esc(match.away_team)}</option></select></div>
                    <div class="col-4"><select class="form-select form-select-sm" data-goal-player="${match.id}"><option value="">Select a player</option></select></div>
                    <div class="col-3"><input type="number" class="form-control form-control-sm" data-goal-minute="${match.id}" value="${match.minute}" min="0" max="90"></div>
                    <div class="col-2"><button class="btn btn-sm btn-success w-100" data-save-goal="${match.id}">Save</button></div>
                  </div>
                </div>`
              : ''}
          </div></div>`;
      }
      html += '</div>';
    }
    document.getElementById('matches-list').innerHTML = html || '<div class="alert alert-secondary">No matches have been added yet.</div>';

    document.querySelectorAll('[data-start]').forEach((button) => {
      button.addEventListener('click', async () => {
        try {
          await SS.api(`/api/admin/matches/${button.dataset.start}`, { method: 'PUT', body: { status: 'live' } });
          show('Live simulation started.');
          await loadMatches();
        } catch (err) { show(err.message); }
      });
    });
    document.querySelectorAll('[data-delete]').forEach((button) => {
      button.addEventListener('click', async () => {
        if (!confirm('Delete this finished match?')) return;
        try {
          await SS.api(`/api/admin/matches/${button.dataset.delete}`, { method: 'DELETE' });
          show('Match deleted.');
          await loadMatches();
        } catch (err) { show(err.message); }
      });
    });
    document.querySelectorAll('[data-goals]').forEach((button) => {
      button.addEventListener('click', async () => {
        const id = button.dataset.goals;
        const box = document.getElementById(`goal-controls-${id}`);
        if (!box) return;
        const teamSelect = box.querySelector(`[data-goal-team="${id}"]`);
        const playerSelect = box.querySelector(`[data-goal-player="${id}"]`);
        const team = teamSelect.value || 'home';
        const ids = matchTeams.get(id) || {};
        const teamId = team === 'home' ? ids.home : ids.away;
        playerSelect.innerHTML = '<option value="">Loading squad…</option>';
        box.classList.toggle('d-none');
        if (box.classList.contains('d-none')) return;
        try {
          await loadPlayersForTeam(teamId);
          playerSelect.innerHTML = playerOptions(teamId);
        } catch (error) {
          playersByTeam.delete(teamId);
          playerSelect.innerHTML = '<option value="">Unlisted player</option>';
          dataStatus.textContent = error.message;
          dataStatus.className = 'small mt-2 text-warning';
        }
      });
    });
    document.querySelectorAll(`[data-goal-team]`).forEach((select) => {
      const id = select.getAttribute('data-goal-team');
      select.addEventListener('change', () => {
        const box = document.getElementById(`goal-controls-${id}`);
        const playerSelect = box.querySelector(`[data-goal-player="${id}"]`);
        const ids = matchTeams.get(id) || {};
        const teamId = select.value === 'home' ? ids.home : ids.away;
        playerSelect.innerHTML = '<option value="">Loading squad…</option>';
        loadPlayersForTeam(teamId).then(() => {
          playerSelect.innerHTML = playerOptions(teamId);
        }).catch((error) => {
          playersByTeam.delete(teamId);
          playerSelect.innerHTML = '<option value="">Unlisted player</option>';
          dataStatus.textContent = error.message;
          dataStatus.className = 'small mt-2 text-warning';
        });
      });
    });
    document.querySelectorAll('[data-save-goal]').forEach((button) => {
      button.addEventListener('click', async () => {
        const id = button.dataset.saveGoal;
        const box = document.getElementById(`goal-controls-${id}`);
        const teamSelect = box.querySelector(`[data-goal-team="${id}"]`);
        const playerSelect = box.querySelector(`[data-goal-player="${id}"]`);
        const minuteInput = box.querySelector(`[data-goal-minute="${id}"]`);
        const team = teamSelect.value;
        const playerId = playerSelect.value;
        const playerName = playerId
          ? playerSelect.options[playerSelect.selectedIndex]?.text.split(' (')[0] || ''
          : '';
        const minute = Number(minuteInput.value);
        try {
          await SS.api(`/api/admin/matches/${id}/events`, {
            method: 'POST',
            body: { type: 'Goal', team, playerId: playerId || null, playerName, detail: 'Goal', minute },
          });
          box.classList.add('d-none');
          show('Goal added.');
          await loadMatches();
        } catch (err) { show(err.message); }
      });
    });
  }

  async function loadLiveTeams() {
    const data = await SS.api('/api/matches/today').catch(() => ({ matches: [] }));
    document.getElementById('live-feed-list').innerHTML = (data.matches || []).length
      ? data.matches.map((match) => `
          <div class="border-bottom py-2">
            <strong>${SS.esc(match.home)} v ${SS.esc(match.away)}</strong>
            <div class="small text-secondary">${SS.esc(match.league || '')} · ${SS.esc(match.status || 'Upcoming')}</div>
          </div>`).join('')
      : '<div class="small text-secondary">No live API fixtures are available.</div>';
  }

  leagueSelect.addEventListener('change', () => {
    const id = leagueSelect.value;
    if (!id) {
      homeSelect.disabled = true; awaySelect.disabled = true;
      homeSelect.innerHTML = '<option value="">Select home team</option>';
      awaySelect.innerHTML = '<option value="">Select away team</option>';
      leagueNameInput.value = '';
      return;
    }
    const league = leagues.find((item) => String(item.id) === id);
    if (league) leagueNameInput.value = league.name;
    loadTeamsForLeague(id);
  });
  leagueNameInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      document.getElementById('btn-populate-leagues').click();
    }
  });
  homeSelect.addEventListener('change', () => renderPreview('home-team', 'home-team-preview'));
  awaySelect.addEventListener('change', () => renderPreview('away-team', 'away-team-preview'));

  document.getElementById('match-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const homeId = homeSelect.value;
    const awayId = awaySelect.value;
    const homeTeam = teamById.get(homeId) || {};
    const awayTeam = teamById.get(awayId) || {};
    await SS.api('/api/admin/matches', {
      method: 'POST',
      body: {
        league: leagueNameInput.value.trim(),
        leagueId: leagueSelect.value || null,
        homeTeam: homeTeam.name || '',
        awayTeam: awayTeam.name || '',
        homeTeamId: homeId || null,
        awayTeamId: awayId || null,
        homeTeamLogo: homeTeam.logo || '',
        awayTeamLogo: awayTeam.logo || '',
        homeOdds: Number(document.getElementById('home-odds').value),
        drawOdds: Number(document.getElementById('draw-odds').value),
        awayOdds: Number(document.getElementById('away-odds').value),
        simulationTarget: document.getElementById('simulation-target').value,
        kickoffAt: new Date(document.getElementById('kickoff').value).getTime(),
      },
    });
    await loadMatches();
  });

  async function loadKyc() {
    const { submissions } = await SS.api('/api/admin/kyc');
    document.getElementById('kyc-list').innerHTML = submissions.map((submission) => `
      <div class="border-bottom py-2">
        <strong>${SS.esc(submission.user_email)}</strong>
        <div class="small">${SS.esc(submission.document_type || 'Document')} · ${submission.status}</div>
        ${submission.full_name ? `<div class="small text-secondary">Submitted name: ${SS.esc(submission.full_name)}</div>` : ''}
        ${submission.rejection_reason ? `<div class="small text-danger">${SS.esc(submission.rejection_reason)}</div>` : ''}
        ${submission.status === 'pending'
          ? `<button class="btn btn-sm btn-outline-success" data-document="${submission.id}">View document</button>
             <button class="btn btn-sm btn-success" data-kyc="${submission.id}:verified">Approve</button>
             <button class="btn btn-sm btn-outline-danger" data-kyc="${submission.id}:rejected">Reject</button>`
          : ''}
      </div>`).join('');
    document.querySelectorAll('[data-document]').forEach((button) => {
      button.addEventListener('click', async () => {
        try {
          const blob = await SS.apiBlob(`/api/admin/kyc/${button.dataset.document}/document`);
          const url = URL.createObjectURL(blob);
          window.open(url, '_blank', 'noopener,noreferrer');
          setTimeout(() => URL.revokeObjectURL(url), 60_000);
        } catch (err) { show(err.message); }
      });
    });
    document.querySelectorAll('[data-kyc]').forEach((button) => {
      const [id, status] = button.dataset.kyc.split(':');
      button.addEventListener('click', async () => {
        const reason = status === 'rejected' ? prompt('Rejection reason') : '';
        if (status === 'rejected' && !reason) return;
        await SS.api(`/api/admin/kyc/${id}/review`, { method: 'POST', body: { status, reason } });
        await loadKyc();
      });
    });
  }

  async function loadWithdrawals() {
    const { withdrawals } = await SS.api('/api/admin/withdrawals');
    document.getElementById('withdrawal-list').innerHTML = withdrawals.map((withdrawal) => `
      <div class="border-bottom py-2">
        <strong>${SS.esc(withdrawal.user_email)}</strong><div class="small">${withdrawal.amount} · ${withdrawal.status}</div>
        ${withdrawal.status === 'pending'
          ? `<button class="btn btn-sm btn-success" data-withdraw="${withdrawal.id}:approve">Approve</button>
             <button class="btn btn-sm btn-outline-danger" data-withdraw="${withdrawal.id}:reject">Reject</button>`
          : ''}
      </div>`).join('');
    document.querySelectorAll('[data-withdraw]').forEach((button) => {
      const [id, action] = button.dataset.withdraw.split(':');
      button.addEventListener('click', async () => {
        const body = action === 'approve' ? { recipientCode: prompt('Paystack recipient code') } : {};
        if (action === 'approve' && !body.recipientCode) return;
        await SS.api(`/api/admin/withdrawals/${id}/${action}`, { method: 'POST', body });
        await loadWithdrawals();
      });
    });
  }

  async function loadAudit() {
    const [payments, audit] = await Promise.all([
      SS.api('/api/admin/payments'),
      SS.api('/api/admin/audit'),
    ]);
    document.getElementById('audit-list').innerHTML =
      payments.payments.map((payment) => `<div class="small">${SS.esc(payment.reference)} · ${payment.purpose} · ${payment.status}</div>`).join('')
      + audit.logs.map((log) => `<div class="small text-secondary">${SS.esc(log.action)} · ${SS.esc(log.target_type)}</div>`).join('');
  }

  dataStatus.textContent = 'Enter a league name to search available competitions.';
  dataStatus.className = 'small mt-2 text-secondary';

  document.getElementById('btn-populate-leagues').addEventListener('click', async () => {
    const btn = document.getElementById('btn-populate-leagues');
    btn.disabled = true;
    btn.textContent = 'Searching…';
    try {
      await searchLeagues(leagueNameInput.value);
    } catch (err) {
      dataStatus.textContent = err.message;
      dataStatus.className = 'small mt-2 text-danger';
    } finally {
      btn.disabled = false;
      btn.textContent = 'Find league';
    }
  });

  document.getElementById('btn-populate-teams').addEventListener('click', async () => {
    const btn = document.getElementById('btn-populate-teams');
    const leagueId = leagueSelect.value;
    if (!leagueId) return show('Select a league first.');
    btn.disabled = true;
    btn.textContent = 'Refreshing teams…';
    try {
      await SS.api(`/api/matches/teams?leagueId=${encodeURIComponent(leagueId)}&refresh=1`);
      await loadTeamsForLeague(leagueId);
    } catch (err) {
      dataStatus.textContent = err.message;
      dataStatus.className = 'small mt-2 text-danger';
    } finally {
      btn.disabled = false;
      btn.textContent = "Refresh selected league's teams";
    }
  });

  await Promise.all([loadLiveTeams(), loadMatches(), loadKyc(), loadWithdrawals(), loadAudit()]);
});
