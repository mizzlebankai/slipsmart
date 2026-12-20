document.addEventListener('DOMContentLoaded', async () => {
  await SS.init();

  if (!SS.me || SS.me.role !== 'superadmin') {
    document.getElementById('superadmin-denied').classList.remove('d-none');
    return;
  }
  document.getElementById('superadmin-app').classList.remove('d-none');

  const errorBox = document.getElementById('superadmin-error');
  const tenantRows = document.getElementById('tenants-rows');
  const auditRows = document.getElementById('audit-rows');
  const providerUsageRows = document.getElementById('provider-usage-rows');
  const providerHealth = document.getElementById('provider-health');
  const transactionRows = document.getElementById('tenant-transactions');
  const tenantDrawer = bootstrap.Offcanvas.getOrCreateInstance(document.getElementById('tenant-drawer'));
  const createTenantModal = bootstrap.Modal.getOrCreateInstance(document.getElementById('create-tenant-modal'));
  const allocateCreditsModal = bootstrap.Modal.getOrCreateInstance(document.getElementById('allocate-credits-modal'));
  let tenants = [];
  let selectedTenant = null;
  let transactionPage = 1;
  let transactionTotal = 0;
  let auditPage = 1;
  let auditTotal = 0;
  const pageSize = 25;

  function showError(message, target = errorBox) {
    target.textContent = message;
    target.classList.remove('d-none');
  }

  function clearError(target = errorBox) {
    target.textContent = '';
    target.classList.add('d-none');
  }

  function formatCount(value) {
    return Number(value || 0).toLocaleString();
  }

  function formatDate(value) {
    if (!value) return '—';
    const date = new Date(Number(value));
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
  }

  function setKpis() {
    const revenue = tenants.reduce((sum, tenant) => sum + Number(tenant.revenue?.ghs || 0), 0);
    const creditsUsed = tenants.reduce((sum, tenant) => sum + Number(
      tenant.counts?.ai_credits_used ?? tenant.counts?.ai_generations ?? 0
    ), 0);
    const activeUsers = tenants.reduce((sum, tenant) => sum + Number(
      tenant.counts?.active_users ?? tenant.counts?.users ?? 0
    ), 0);
    document.getElementById('kpi-tenants').textContent = formatCount(tenants.length);
    document.getElementById('kpi-revenue').textContent = SS.ghs(revenue);
    document.getElementById('kpi-ai-credits').textContent = formatCount(creditsUsed);
    document.getElementById('kpi-active-users').textContent = formatCount(activeUsers);
  }

  function renderTenants() {
    if (!tenants.length) {
      tenantRows.innerHTML = '<tr><td colspan="8" class="text-secondary p-3">No tenants created yet.</td></tr>';
      return;
    }
    tenantRows.innerHTML = tenants.map((tenant) => {
      const id = Number(tenant.id);
      const status = String(tenant.status || 'unknown');
      const statusClass = status === 'active' ? 'text-bg-success' : 'text-bg-secondary';
      const owner = tenant.owner_name || tenant.owner_email
        ? `${SS.esc(tenant.owner_name || '—')}<div class="small text-secondary">${SS.esc(tenant.owner_email || '')}</div>`
        : '<span class="text-secondary">No owner</span>';
      const disableAction = status === 'active' && tenant.slug !== 'default'
        ? `<button class="btn btn-sm btn-outline-warning" data-tenant-disable="${id}">Disable</button>`
        : '';
      const impersonateAction = status === 'active'
        ? `<button class="btn btn-sm btn-outline-info" data-tenant-impersonate="${id}">Impersonate</button>`
        : '';
      return `<tr>
        <td class="fw-semibold">${SS.esc(tenant.name)}</td>
        <td><code>${SS.esc(tenant.slug)}</code></td>
        <td>${owner}</td>
        <td>${formatCount(tenant.counts?.users)}</td>
        <td>${SS.ghs(Number(tenant.revenue?.minorUnits || 0) / 100)}</td>
        <td>${formatCount(tenant.counts?.ai_credits_used ?? tenant.counts?.ai_generations)}</td>
        <td><span class="badge ${statusClass}">${SS.esc(status)}</span></td>
        <td>
          <div class="d-flex gap-1 flex-wrap">
            <button class="btn btn-sm btn-outline-light" data-tenant-view="${id}">View</button>
            ${impersonateAction}
            ${disableAction}
            <button class="btn btn-sm btn-outline-success" data-tenant-allocate="${id}">Allocate credits</button>
          </div>
        </td>
      </tr>`;
    }).join('');

    tenantRows.querySelectorAll('[data-tenant-view]').forEach((button) => {
      button.addEventListener('click', () => openTenant(button.dataset.tenantView));
    });
    tenantRows.querySelectorAll('[data-tenant-impersonate]').forEach((button) => {
      button.addEventListener('click', () => impersonateTenant(button.dataset.tenantImpersonate, button));
    });
    tenantRows.querySelectorAll('[data-tenant-disable]').forEach((button) => {
      button.addEventListener('click', () => disableTenant(button.dataset.tenantDisable, button));
    });
    tenantRows.querySelectorAll('[data-tenant-allocate]').forEach((button) => {
      button.addEventListener('click', () => openAllocateCredits(button.dataset.tenantAllocate));
    });
  }

  async function loadTenants() {
    clearError();
    tenantRows.innerHTML = '<tr><td colspan="8" class="text-secondary p-3">Loading tenants…</td></tr>';
    try {
      const result = await SS.api('/api/superadmin/tenants');
      tenants = Array.isArray(result.tenants) ? result.tenants : [];
      setKpis();
      renderTenants();
    } catch (err) {
      tenantRows.innerHTML = '<tr><td colspan="8" class="text-danger p-3">Could not load tenants.</td></tr>';
      showError(err.message);
    }
  }

  function setPageControls(prefix, page, total) {
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    document.getElementById(`${prefix}-page-label`).textContent =
      `Page ${page} of ${pageCount} · ${formatCount(total)} entries`;
    document.getElementById(`${prefix}-prev`).disabled = page <= 1;
    document.getElementById(`${prefix}-next`).disabled = page >= pageCount;
  }

  async function loadTransactions() {
    if (!selectedTenant) return;
    transactionRows.innerHTML = '<tr><td colspan="3" class="text-secondary">Loading…</td></tr>';
    try {
      const result = await SS.api(
        `/api/superadmin/tenants/${selectedTenant.id}/transactions?page=${transactionPage}&limit=${pageSize}`
      );
      transactionTotal = Number(result.total || 0);
      transactionRows.innerHTML = result.entries.length
        ? result.entries.map((entry) => {
          const amount = Number(entry.amount || 0);
          const isCredit = entry.type === 'ai_credit_usage' || entry.type === 'credit_allocation';
          const displayedAmount = isCredit ? `${formatCount(Math.abs(amount))} credits` : SS.ghs(amount / 100);
          return `<tr>
            <td><span class="badge text-bg-secondary">${SS.esc(entry.type)}</span></td>
            <td>${amount < 0 ? '−' : '+'}${SS.esc(displayedAmount)}</td>
            <td class="small text-secondary">${SS.esc(formatDate(entry.created_at))}</td>
          </tr>`;
        }).join('')
        : '<tr><td colspan="3" class="text-secondary">No transactions.</td></tr>';
      setPageControls('transactions', transactionPage, transactionTotal);
    } catch (err) {
      transactionRows.innerHTML = '<tr><td colspan="3" class="text-danger">Could not load transactions.</td></tr>';
      showError(err.message, document.getElementById('tenant-drawer-error'));
    }
  }

  function loadBrandingEditor(branding) {
    let parsed = branding;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        parsed = {};
      }
    }
    parsed = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    document.getElementById('branding-name').value = parsed.name || parsed.siteName || parsed.site_name || '';
    const color = parsed.primaryColor || parsed.primary_color || parsed.primary;
    document.getElementById('branding-primary').value =
      typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? color : '#39e58c';
    document.getElementById('branding-logo').value =
      parsed.logoUrl || parsed.logo_url || (typeof parsed.logo === 'string' ? parsed.logo : '') || '';
  }

  async function openTenant(tenantId) {
    selectedTenant = tenants.find((tenant) => Number(tenant.id) === Number(tenantId));
    if (!selectedTenant) return;
    transactionPage = 1;
    clearError(document.getElementById('tenant-drawer-error'));
    document.getElementById('tenant-drawer-title').textContent = selectedTenant.name;
    document.getElementById('tenant-drawer-subtitle').textContent = `Tenant slug: ${selectedTenant.slug}`;
    document.getElementById('tenant-ai-usage').textContent = 'Loading…';
    loadBrandingEditor(selectedTenant.branding_json);
    tenantDrawer.show();

    const usageRequest = SS.api(`/api/superadmin/tenants/${selectedTenant.id}/ai-usage`);
    const transactionsRequest = loadTransactions();
    try {
      const usage = await usageRequest;
      document.getElementById('tenant-ai-usage').textContent =
        `${formatCount(usage.generations)} generations · ${formatCount(usage.creditsUsed)} credits used · ${formatCount(usage.allocatedCreditsRemaining)} tenant-pool credits remaining`;
    } catch (err) {
      document.getElementById('tenant-ai-usage').textContent = 'AI usage could not be loaded.';
      showError(err.message, document.getElementById('tenant-drawer-error'));
    }
    await transactionsRequest;
  }

  async function disableTenant(tenantId, button) {
    const tenant = tenants.find((item) => Number(item.id) === Number(tenantId));
    if (!tenant || !confirm(`Disable tenant "${tenant.name}"? Its users will no longer be able to access it.`)) return;
    button.disabled = true;
    try {
      await SS.api(`/api/superadmin/tenants/${tenant.id}`, { method: 'DELETE' });
      SS.toast(`Tenant "${tenant.name}" disabled.`);
      await loadTenants();
      if (Number(selectedTenant?.id) === Number(tenant.id)) tenantDrawer.hide();
    } catch (err) {
      showError(err.message);
      button.disabled = false;
    }
  }

  async function impersonateTenant(tenantId, button) {
    const tenant = tenants.find((item) => Number(item.id) === Number(tenantId));
    if (!tenant || !confirm(`Impersonate the subadmin for "${tenant.name}"?`)) return;
    button.disabled = true;
    try {
      await SS.api(`/api/superadmin/tenants/${tenant.id}/impersonate`, { method: 'POST' });
      location.href = SS.tenantUrl('/admin.html');
    } catch (err) {
      showError(err.message);
      button.disabled = false;
    }
  }

  function openAllocateCredits(tenantId) {
    selectedTenant = tenants.find((tenant) => Number(tenant.id) === Number(tenantId));
    if (!selectedTenant) return;
    document.getElementById('allocate-credits-tenant').textContent =
      `${selectedTenant.name} · ${formatCount(selectedTenant.ai_credits)} available credits`;
    document.getElementById('allocate-credits-amount').value = '';
    allocateCreditsModal.show();
  }

  async function loadAudit() {
    auditRows.innerHTML = '<tr><td colspan="6" class="text-secondary p-3">Loading audit events…</td></tr>';
    try {
      const result = await SS.api(`/api/superadmin/audit-logs?page=${auditPage}&limit=${pageSize}`);
      auditTotal = Number(result.total || 0);
      auditRows.innerHTML = result.logs.length
        ? result.logs.map((entry) => {
          let metadata = entry.metadata_json || '{}';
          try {
            metadata = JSON.stringify(JSON.parse(metadata));
          } catch {
            metadata = String(metadata);
          }
          const target = [entry.target_type, entry.target_id].filter(Boolean).join(' · ');
          return `<tr>
            <td class="small text-secondary">${SS.esc(formatDate(entry.created_at))}</td>
            <td>${SS.esc(entry.actor_user_id ?? 'System')}</td>
            <td>${SS.esc(entry.tenant_id ?? 'Platform')}</td>
            <td>${SS.esc(entry.action)}</td>
            <td>${SS.esc(target || '—')}</td>
            <td class="small text-secondary text-break">${SS.esc(metadata)}</td>
          </tr>`;
        }).join('')
        : '<tr><td colspan="6" class="text-secondary p-3">No audit events.</td></tr>';
      setPageControls('audit', auditPage, auditTotal);
    } catch (err) {
      auditRows.innerHTML = '<tr><td colspan="6" class="text-danger p-3">Could not load audit events.</td></tr>';
      showError(err.message);
    }
  }

  function providerStatusBadge(status) {
    const classes = {
      ok: 'text-bg-success',
      exhausted: 'text-bg-warning',
      disabled: 'text-bg-secondary',
    };
    const label = status || 'disabled';
    return `<span class="badge ${classes[label] || 'text-bg-secondary'}">${SS.esc(label)}</span>`;
  }

  async function loadProviders() {
    clearError();
    providerUsageRows.innerHTML = '<tr><td colspan="6" class="text-secondary p-3">Loading provider usage…</td></tr>';
    providerHealth.innerHTML = '<span class="text-secondary">Loading provider health…</span>';
    const date = document.getElementById('providers-date').value;
    try {
      const [usageResult, healthResult] = await Promise.all([
        SS.api(`/api/superadmin/provider-usage?date=${encodeURIComponent(date)}`),
        SS.api('/api/superadmin/provider-health'),
      ]);
      providerHealth.innerHTML = Object.entries(healthResult)
        .map(([provider, status]) => `<span class="d-inline-flex align-items-center gap-2 rounded border px-2 py-1">
          <span>${SS.esc(provider)}</span>${providerStatusBadge(status)}
        </span>`).join('');

      const rows = [];
      for (const provider of usageResult.providers) {
        const global = provider.global;
        rows.push(`<tr>
          <td class="fw-semibold">${SS.esc(provider.provider)}</td>
          <td>Global</td>
          <td>${formatCount(global.request_count)}</td>
          <td>${formatCount(global.error_count)}</td>
          <td>
            <div class="d-flex align-items-center gap-2 flex-wrap">
              <input class="form-control form-control-sm" style="width: 7rem" type="number" min="0" step="1"
                aria-label="${SS.esc(provider.provider)} daily limit" data-provider-limit="${SS.esc(provider.provider)}"
                value="${Number(provider.daily_limit)}">
              <label class="small d-flex align-items-center gap-1">
                <input type="checkbox" data-provider-enabled="${SS.esc(provider.provider)}" ${provider.enabled ? 'checked' : ''}>
                Enabled
              </label>
              <button class="btn btn-sm btn-outline-success" type="button" data-provider-save="${SS.esc(provider.provider)}">Save</button>
            </div>
          </td>
          <td class="small text-secondary text-break">${SS.esc(global.last_error || '—')}</td>
        </tr>`);
        for (const tenant of provider.tenants) {
          rows.push(`<tr>
            <td></td>
            <td>${SS.esc(tenant.tenant_name || `Tenant ${tenant.tenant_id}`)}</td>
            <td>${formatCount(tenant.request_count)}</td>
            <td>${formatCount(tenant.error_count)}</td>
            <td class="text-secondary">—</td>
            <td class="small text-secondary text-break">${SS.esc(tenant.last_error || '—')}</td>
          </tr>`);
        }
      }
      providerUsageRows.innerHTML = rows.length
        ? rows.join('')
        : '<tr><td colspan="6" class="text-secondary p-3">No providers are configured.</td></tr>';
      providerUsageRows.querySelectorAll('[data-provider-save]').forEach((button) => {
        button.addEventListener('click', async () => {
          const row = button.closest('tr');
          const provider = button.dataset.providerSave;
          const dailyLimit = Number(row.querySelector(`[data-provider-limit="${provider}"]`).value);
          const enabled = row.querySelector(`[data-provider-enabled="${provider}"]`).checked;
          if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 0) {
            showError('Daily limit must be a non-negative whole number.');
            return;
          }
          button.disabled = true;
          try {
            await SS.api(`/api/superadmin/provider-config/${encodeURIComponent(provider)}`, {
              method: 'PATCH',
              body: { daily_limit: dailyLimit, enabled },
            });
            SS.toast(`${provider} configuration updated.`);
            await loadProviders();
          } catch (err) {
            showError(err.message);
          } finally {
            button.disabled = false;
          }
        });
      });
    } catch (err) {
      providerUsageRows.innerHTML = '<tr><td colspan="6" class="text-danger p-3">Could not load provider usage.</td></tr>';
      providerHealth.innerHTML = '<span class="text-danger">Could not load provider health.</span>';
      showError(err.message);
    }
  }

  function showCreatedTenantResult(result) {
    const box = document.getElementById('create-tenant-result');
    box.replaceChildren();
    const title = document.createElement('div');
    title.className = 'fw-semibold mb-1';
    title.textContent = 'Tenant created. Share this one-time owner setup link securely:';
    box.appendChild(title);

    if (result.passwordResetLink) {
      let resetUrl;
      try {
        resetUrl = new URL(result.passwordResetLink);
      } catch {
        resetUrl = null;
      }
      if (resetUrl?.protocol === 'https:') {
        const link = document.createElement('a');
        link.href = resetUrl.href;
        link.textContent = resetUrl.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.className = 'd-block text-break';
        box.appendChild(link);
      } else {
        const linkText = document.createElement('code');
        linkText.className = 'd-block text-break';
        linkText.textContent = result.passwordResetLink;
        box.appendChild(linkText);
      }
    } else if (result.inviteToken) {
      const endpoint = document.createElement('div');
      endpoint.textContent = `Invite endpoint: ${result.inviteEndpoint || '/api/auth/accept-invite'}`;
      box.appendChild(endpoint);
      const token = document.createElement('code');
      token.className = 'd-block text-break mt-1';
      token.textContent = result.inviteToken;
      box.appendChild(token);
      const expiry = document.createElement('div');
      expiry.className = 'small mt-1';
      expiry.textContent = `Expires: ${formatDate(result.inviteExpiresAt)}`;
      box.appendChild(expiry);
    }
    box.classList.remove('d-none');
  }

  document.getElementById('refresh-tenants').addEventListener('click', loadTenants);
  document.getElementById('refresh-audit').addEventListener('click', () => {
    auditPage = 1;
    loadAudit();
  });
  document.getElementById('audit-tab').addEventListener('shown.bs.tab', loadAudit);
  document.getElementById('providers-tab').addEventListener('shown.bs.tab', loadProviders);
  document.getElementById('refresh-providers').addEventListener('click', loadProviders);
  document.getElementById('load-provider-usage').addEventListener('click', loadProviders);
  document.getElementById('providers-date').value = new Date().toISOString().slice(0, 10);
  document.getElementById('audit-prev').addEventListener('click', () => {
    if (auditPage > 1) {
      auditPage -= 1;
      loadAudit();
    }
  });
  document.getElementById('audit-next').addEventListener('click', () => {
    if (auditPage * pageSize < auditTotal) {
      auditPage += 1;
      loadAudit();
    }
  });
  document.getElementById('transactions-prev').addEventListener('click', () => {
    if (transactionPage > 1) {
      transactionPage -= 1;
      loadTransactions();
    }
  });
  document.getElementById('transactions-next').addEventListener('click', () => {
    if (transactionPage * pageSize < transactionTotal) {
      transactionPage += 1;
      loadTransactions();
    }
  });

  document.getElementById('tenant-branding-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!selectedTenant) return;
    const branding = selectedTenant.branding_json && typeof selectedTenant.branding_json === 'object'
      ? { ...selectedTenant.branding_json }
      : {};
    const name = document.getElementById('branding-name').value.trim();
    const logo = document.getElementById('branding-logo').value.trim();
    branding.name = name;
    branding.primaryColor = document.getElementById('branding-primary').value;
    if (logo) branding.logoUrl = logo;
    else delete branding.logoUrl;
    const button = document.getElementById('save-branding');
    button.disabled = true;
    clearError(document.getElementById('tenant-drawer-error'));
    try {
      const result = await SS.api(`/api/superadmin/tenants/${selectedTenant.id}`, {
        method: 'PATCH',
        body: { branding_json: branding },
      });
      selectedTenant.branding_json = result.tenant.branding_json;
      SS.toast('Tenant branding saved.');
      await loadTenants();
    } catch (err) {
      showError(err.message, document.getElementById('tenant-drawer-error'));
    } finally {
      button.disabled = false;
    }
  });

  document.getElementById('allocate-credits-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!selectedTenant) return;
    const input = document.getElementById('allocate-credits-amount');
    const credits = Number(input.value);
    if (!Number.isSafeInteger(credits) || credits < 1) {
      input.setCustomValidity('Enter a positive whole number of credits.');
      input.reportValidity();
      return;
    }
    input.setCustomValidity('');
    const button = document.getElementById('allocate-credits-submit');
    button.disabled = true;
    try {
      const result = await SS.api(`/api/superadmin/tenants/${selectedTenant.id}/credits`, {
        method: 'POST',
        body: { credits },
      });
      SS.toast(`${formatCount(result.allocated)} credits allocated.`);
      allocateCreditsModal.hide();
      await loadTenants();
      if (document.getElementById('tenant-drawer').classList.contains('show')) {
        await openTenant(selectedTenant.id);
      }
    } catch (err) {
      showError(err.message);
    } finally {
      button.disabled = false;
    }
  });

  document.getElementById('create-tenant-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const button = document.getElementById('create-tenant-submit');
    const resultBox = document.getElementById('create-tenant-result');
    resultBox.replaceChildren();
    resultBox.classList.add('d-none');
    clearError();
    button.disabled = true;
    const formData = new FormData(form);
    try {
      const result = await SS.api('/api/superadmin/tenants', {
        method: 'POST',
        body: {
          name: formData.get('name'),
          slug: formData.get('slug'),
          owner_email: formData.get('owner_email'),
          owner_name: formData.get('owner_name'),
        },
      });
      showCreatedTenantResult(result);
      form.reset();
      await loadTenants();
    } catch (err) {
      showError(err.message);
    } finally {
      button.disabled = false;
    }
  });

  const tenantNameInput = document.getElementById('tenant-name');
  tenantNameInput.addEventListener('input', () => {
    const slugInput = document.getElementById('tenant-slug');
    if (slugInput.dataset.edited === 'true') return;
    slugInput.value = tenantNameInput.value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  });
  document.getElementById('tenant-slug').addEventListener('input', (event) => {
    event.currentTarget.dataset.edited = 'true';
  });
  document.getElementById('create-tenant-modal').addEventListener('hidden.bs.modal', () => {
    document.getElementById('create-tenant-result').classList.add('d-none');
    document.getElementById('tenant-slug').dataset.edited = 'false';
    clearError();
  });

  loadTenants();
});
