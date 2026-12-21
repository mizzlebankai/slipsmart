document.addEventListener('DOMContentLoaded', async () => {
  const denied = document.getElementById('admin-denied');
  const app = document.getElementById('admin-app');
  const errorBox = document.getElementById('admin-error');
  const successBox = document.getElementById('admin-success');

  function showError(error) {
    errorBox.textContent = error?.message || 'Unable to load tenant admin data.';
    errorBox.classList.remove('d-none');
    successBox.classList.add('d-none');
  }

  function showSuccess(message) {
    successBox.textContent = message;
    successBox.classList.remove('d-none');
    errorBox.classList.add('d-none');
  }

  function dateLabel(value) {
    const date = new Date(Number(value));
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
  }

  function paginationState(page, total, limit, previousButton, nextButton, label) {
    const pageCount = Math.max(1, Math.ceil(total / limit));
    label.textContent = total
      ? `Showing ${(page - 1) * limit + 1}–${Math.min(page * limit, total)} of ${total}`
      : 'No records';
    previousButton.disabled = page <= 1;
    nextButton.disabled = page >= pageCount;
  }

  try {
    await SS.init();
  } catch (error) {
    showError(error);
    return;
  }

  if (!SS.me || (!SS.me.is_admin && !['subadmin', 'superadmin'].includes(SS.me.role))) {
    denied.classList.remove('d-none');
    return;
  }
  app.classList.remove('d-none');

  const userState = { page: 1, limit: 20, total: 0, search: '', request: 0 };
  const transactionState = { page: 1, limit: 20, total: 0 };
  const salesState = { page: 1, limit: 20, total: 0 };
  const aiState = { page: 1, limit: 20, total: 0 };
  let selectedUserId = null;
  let searchTimer = null;
  const allocateModal = bootstrap.Modal.getOrCreateInstance(document.getElementById('allocate-modal'));

  const tenantName = SS.me.tenant_name || SS.me.tenant_slug;
  if (tenantName) document.getElementById('tenant-label').textContent = tenantName;

  async function loadDashboard() {
    const data = await SS.api('/api/subadmin/dashboard');
    document.getElementById('kpi-sales').textContent = SS.ghs(data.salesToday?.ghs || 0);
    document.getElementById('kpi-sales-count').textContent =
      `${Number(data.salesToday?.transactions || 0).toLocaleString()} completed transactions today`;
    document.getElementById('kpi-slips').textContent = Number(data.activeSlips || 0).toLocaleString();
    document.getElementById('kpi-users').textContent = Number(data.users || 0).toLocaleString();
    document.getElementById('kpi-credits').textContent = Number(data.aiCreditsRemaining || 0).toLocaleString();
  }

  async function loadSlips() {
    const { slips = [] } = await SS.api('/api/slips');
    const slipsBox = document.getElementById('tenant-slips');
    slipsBox.innerHTML = slips.length
      ? slips.map((slip) => `
        <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 border-bottom border-secondary py-3">
          <div>
            <div class="fw-semibold">${SS.esc(slip.title)}</div>
            <div class="small text-secondary">${SS.esc(slip.league || 'Mixed')} · ${SS.ghs(slip.priceGhs)} · Odds ${SS.esc(slip.oddsSummary || '—')}</div>
            <div class="small text-secondary">${SS.esc(slip.description || '')}</div>
          </div>
          <div class="d-flex align-items-center gap-2">
            <span class="badge ${slip.isActive ? 'text-bg-success' : 'text-bg-secondary'}">${slip.isActive ? 'Published' : 'Inactive'}</span>
            <button class="btn btn-sm btn-outline-warning" type="button" data-slip-toggle="${Number(slip.id)}" data-slip-active="${slip.isActive ? 'true' : 'false'}">${slip.isActive ? 'Deactivate' : 'Publish'}</button>
            <button class="btn btn-sm btn-outline-danger" type="button" data-slip-delete="${Number(slip.id)}" data-slip-title="${SS.esc(slip.title)}" aria-label="Delete ${SS.esc(slip.title)}"><i class="bi bi-trash3"></i></button>
          </div>
        </div>`).join('')
      : '<p class="text-secondary small mb-0">No slips yet. Publish one above to start selling to users in this tenant.</p>';

    slipsBox.querySelectorAll('[data-slip-toggle]').forEach((button) => {
      button.addEventListener('click', async () => {
        const slipId = Number(button.dataset.slipToggle);
        button.disabled = true;
        try {
          await SS.api(`/api/slips/${slipId}`, {
            method: 'PUT',
            body: { isActive: button.dataset.slipActive !== 'true' },
          });
          showSuccess(button.dataset.slipActive === 'true' ? 'Slip unpublished.' : 'Slip published to your tenant.');
          await Promise.all([loadSlips(), loadDashboard()]);
        } catch (error) {
          showError(error);
          button.disabled = false;
        }
      });
    });

    slipsBox.querySelectorAll('[data-slip-delete]').forEach((button) => {
      button.addEventListener('click', async () => {
        if (!confirm(`Delete "${button.dataset.slipTitle}"? Existing purchases will remain in the tenant ledger.`)) return;
        button.disabled = true;
        try {
          await SS.api(`/api/slips/${Number(button.dataset.slipDelete)}`, { method: 'DELETE' });
          showSuccess('Slip deleted.');
          await Promise.all([loadSlips(), loadDashboard()]);
        } catch (error) {
          showError(error);
          button.disabled = false;
        }
      });
    });
  }

  async function loadSales() {
    const params = new URLSearchParams({
      page: String(salesState.page),
      limit: String(salesState.limit),
    });
    const data = await SS.api(`/api/subadmin/sales?${params}`);
    salesState.total = data.total;
    const rows = data.sales || [];
    document.getElementById('sales-table').innerHTML = rows.length
      ? rows.map((sale) => `<tr>
          <td class="small text-secondary">${SS.esc(dateLabel(sale.paid_at || sale.created_at))}</td>
          <td>${SS.esc(sale.slip_title || 'Deleted slip')}</td>
          <td><div>${SS.esc(sale.user_name || 'Unnamed user')}</div><div class="small text-secondary">${SS.esc(sale.user_email || '')}</div></td>
          <td class="small text-secondary">${SS.esc(sale.reference || '—')}</td>
          <td class="text-end">${SS.ghs(Number(sale.amount || 0) / 100)}</td>
        </tr>`).join('')
      : '<tr><td colspan="5" class="text-secondary">No completed slip sales yet.</td></tr>';
    paginationState(
      salesState.page,
      salesState.total,
      salesState.limit,
      document.getElementById('sales-prev'),
      document.getElementById('sales-next'),
      document.getElementById('sales-pagination-label')
    );
  }

  async function loadUsers() {
    const request = ++userState.request;
    const params = new URLSearchParams({
      page: String(userState.page),
      limit: String(userState.limit),
    });
    if (userState.search) params.set('search', userState.search);
    const data = await SS.api(`/api/subadmin/users?${params}`);
    if (request !== userState.request) return;
    userState.total = data.total;
    const rows = data.users || [];
    document.getElementById('users-table').innerHTML = rows.length
      ? rows.map((user) => {
        const userId = Number(user.id);
        const canAllocate = user.role === 'user' && Number.isSafeInteger(userId) && userId > 0;
        return `<tr>
          <td><div class="fw-semibold">${SS.esc(user.name || 'Unnamed user')}</div><div class="small text-secondary">${SS.esc(user.email || '')}</div></td>
          <td><span class="badge text-bg-secondary">${SS.esc(user.role || 'user')}</span></td>
          <td>${Number(user.ai_credits || 0).toLocaleString()}</td>
          <td><span class="badge ${user.is_banned ? 'text-bg-danger' : 'text-bg-success'}">${user.is_banned ? 'Banned' : 'Active'}</span></td>
          <td class="text-end">${canAllocate
            ? `<button class="btn btn-sm btn-outline-success" type="button" data-allocate="${userId}" data-user-label="${SS.esc(user.name || user.email || `User ${userId}`)}">Allocate credits</button>`
            : '<span class="small text-secondary">—</span>'}</td>
        </tr>`;
      }).join('')
      : '<tr><td colspan="5" class="text-secondary">No users found.</td></tr>';

    document.querySelectorAll('#users-table [data-allocate]').forEach((button) => {
      button.addEventListener('click', () => {
        selectedUserId = Number(button.dataset.allocate);
        document.getElementById('allocate-user-label').textContent = `Allocate from the tenant pool to ${button.dataset.userLabel}.`;
        document.getElementById('allocate-credits').value = '';
        allocateModal.show();
      });
    });
    paginationState(
      userState.page,
      userState.total,
      userState.limit,
      document.getElementById('users-prev'),
      document.getElementById('users-next'),
      document.getElementById('users-pagination-label')
    );
  }

  async function loadTransactions() {
    const params = new URLSearchParams({
      page: String(transactionState.page),
      limit: String(transactionState.limit),
    });
    const data = await SS.api(`/api/subadmin/transactions?${params}`);
    transactionState.total = data.total;
    const rows = data.entries || [];
    document.getElementById('transactions-table').innerHTML = rows.length
      ? rows.map((entry) => `<tr>
          <td class="small text-secondary">${SS.esc(dateLabel(entry.created_at))}</td>
          <td><span class="badge text-bg-secondary">${SS.esc(entry.type || '—')}</span></td>
          <td class="small text-secondary">${SS.esc(entry.reference || '—')}</td>
          <td class="text-end">${Number(entry.amount || 0).toLocaleString()}</td>
          <td class="text-end">${Number(entry.balance_after || 0).toLocaleString()}</td>
        </tr>`).join('')
      : '<tr><td colspan="5" class="text-secondary">No transactions recorded.</td></tr>';
    paginationState(
      transactionState.page,
      transactionState.total,
      transactionState.limit,
      document.getElementById('transactions-prev'),
      document.getElementById('transactions-next'),
      document.getElementById('transactions-pagination-label')
    );
  }

  async function loadAiUsage() {
    const params = new URLSearchParams({
      page: String(aiState.page),
      limit: String(aiState.limit),
    });
    const data = await SS.api(`/api/subadmin/ai-usage?${params}`);
    aiState.total = Number(data.generations || 0);
    document.getElementById('ai-generations').textContent = aiState.total.toLocaleString();
    document.getElementById('ai-credits-used').textContent = Number(data.creditsUsed || 0).toLocaleString();
    document.getElementById('ai-credits-remaining').textContent = Number(data.aiCreditsRemaining || 0).toLocaleString();
    const rows = data.entries || [];
    document.getElementById('ai-usage-table').innerHTML = rows.length
      ? rows.map((entry) => `<tr>
          <td class="small text-secondary">${SS.esc(dateLabel(entry.created_at))}</td>
          <td><div class="fw-semibold">${SS.esc(entry.user_name || 'Unnamed user')}</div><div class="small text-secondary">${SS.esc(entry.user_email || '')}</div></td>
          <td>${SS.esc(entry.filename || '—')}</td>
          <td class="text-end">#${Number(entry.id).toLocaleString()}</td>
        </tr>`).join('')
      : '<tr><td colspan="4" class="text-secondary">No AI generations recorded.</td></tr>';
    paginationState(
      aiState.page,
      aiState.total,
      aiState.limit,
      document.getElementById('ai-prev'),
      document.getElementById('ai-next'),
      document.getElementById('ai-pagination-label')
    );
  }

  async function loadBranding() {
    const { branding = {} } = await SS.api('/api/subadmin/branding');
    document.getElementById('branding-name').value = branding.name || branding.siteName || branding.site_name || '';
    document.getElementById('branding-logo').value = branding.logoUrl || branding.logo_url || branding.logo || '';
    const color = branding.primaryColor || branding.primary_color || branding.primary;
    if (typeof color === 'string' && CSS.supports('color', color)) {
      document.getElementById('branding-color').value = color;
    }
  }

  document.getElementById('users-search').addEventListener('input', (event) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      userState.search = event.target.value.trim();
      userState.page = 1;
      loadUsers().catch(showError);
    }, 250);
  });

  document.getElementById('users-prev').addEventListener('click', () => {
    if (userState.page > 1) {
      userState.page -= 1;
      loadUsers().catch(showError);
    }
  });
  document.getElementById('users-next').addEventListener('click', () => {
    if (userState.page * userState.limit < userState.total) {
      userState.page += 1;
      loadUsers().catch(showError);
    }
  });

  document.getElementById('slip-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = document.getElementById('slip-submit');
    button.disabled = true;
    try {
      await SS.api('/api/slips', {
        method: 'POST',
        body: {
          title: document.getElementById('slip-title').value.trim(),
          league: document.getElementById('slip-league').value.trim(),
          oddsSummary: document.getElementById('slip-odds').value.trim(),
          priceGhs: Number(document.getElementById('slip-price').value),
          description: document.getElementById('slip-description').value.trim(),
          content: document.getElementById('slip-content').value.trim(),
        },
      });
      event.currentTarget.reset();
      showSuccess('Slip published. Tenant users can now purchase it from the slips page.');
      await Promise.all([loadSlips(), loadDashboard()]);
    } catch (error) {
      showError(error);
    } finally {
      button.disabled = false;
    }
  });

  for (const [prefix, state, load] of [
    ['transactions', transactionState, loadTransactions],
    ['sales', salesState, loadSales],
    ['ai', aiState, loadAiUsage],
  ]) {
    document.getElementById(`${prefix}-prev`).addEventListener('click', () => {
      if (state.page > 1) {
        state.page -= 1;
        load().catch(showError);
      }
    });
    document.getElementById(`${prefix}-next`).addEventListener('click', () => {
      if (state.page * state.limit < state.total) {
        state.page += 1;
        load().catch(showError);
      }
    });
  }

  document.getElementById('allocate-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const amount = Number(document.getElementById('allocate-credits').value);
    const submit = document.getElementById('allocate-submit');
    if (!Number.isSafeInteger(selectedUserId) || !Number.isSafeInteger(amount) || amount < 1) {
      showError(new Error('Enter a positive whole number of credits.'));
      return;
    }
    submit.disabled = true;
    try {
      await SS.api('/api/subadmin/credits/allocate', {
        method: 'POST',
        body: { userId: selectedUserId, credits: amount },
      });
      allocateModal.hide();
      showSuccess(`${amount.toLocaleString()} AI credits allocated.`);
      await Promise.all([loadUsers(), loadDashboard()]);
    } catch (error) {
      showError(error);
    } finally {
      submit.disabled = false;
    }
  });

  document.getElementById('branding-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = document.getElementById('branding-save');
    const status = document.getElementById('branding-status');
    const branding = {
      name: document.getElementById('branding-name').value.trim(),
      logoUrl: document.getElementById('branding-logo').value.trim(),
      primaryColor: document.getElementById('branding-color').value,
    };
    button.disabled = true;
    status.textContent = 'Saving…';
    try {
      await SS.api('/api/subadmin/branding', { method: 'PATCH', body: { branding } });
      status.textContent = 'Branding saved.';
      showSuccess('Tenant branding updated.');
    } catch (error) {
      status.textContent = error.message;
      showError(error);
    } finally {
      button.disabled = false;
    }
  });

  const initialLoads = await Promise.allSettled([
    loadDashboard(),
    loadSlips(),
    loadSales(),
    loadUsers(),
    loadTransactions(),
    loadAiUsage(),
    loadBranding(),
  ]);
  const firstError = initialLoads.find((result) => result.status === 'rejected');
  if (firstError) showError(firstError.reason);
});
