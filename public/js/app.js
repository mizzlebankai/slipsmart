/* SlipSmart shared frontend core: API client, session state, layout, payments. */
window.SS = (() => {
  let me = null;
  let config = null;
  let branding = null;
  let firebaseReady = false;
  let impersonationToken = sessionStorage.getItem('slipsmart-impersonation-token') || '';
  let theme = 'light';
  const tenantPathSlug = (() => {
    const match = window.location.pathname.match(/^\/t\/([^/]+)(?:\/|$)/);
    if (!match) return '';
    try {
      return decodeURIComponent(match[1]).toLowerCase();
    } catch {
      return '';
    }
  })();
  let tenantSelector = (() => {
    if (tenantPathSlug) {
      sessionStorage.setItem('slipsmart-tenant', tenantPathSlug);
      return tenantPathSlug;
    }
    const params = new URLSearchParams(window.location.search);
    const queryTenant = params.get('tenant');
    if (queryTenant?.trim()) {
      sessionStorage.setItem('slipsmart-tenant', queryTenant.trim());
      return queryTenant.trim();
    }

    const hostname = window.location.hostname.toLowerCase();
    if (hostname.endsWith('.localhost')) return hostname.slice(0, -'.localhost'.length).split('.')[0];
    const labels = hostname.split('.');
    if (labels.length > 2 && labels[0] !== 'www') {
      sessionStorage.setItem('slipsmart-tenant', labels[0]);
      return labels[0];
    }
    return sessionStorage.getItem('slipsmart-tenant') || '';
  })();

  function isDevelopmentHost() {
    const hostname = window.location.hostname.toLowerCase();
    return hostname === 'localhost'
      || hostname.endsWith('.localhost')
      || hostname === '127.0.0.1'
      || hostname.endsWith('.test')
      || hostname.endsWith('.local');
  }

  function clearImpersonation() {
    impersonationToken = '';
    sessionStorage.removeItem('slipsmart-impersonation-token');
    const previousTenant = sessionStorage.getItem('slipsmart-previous-tenant');
    if (previousTenant !== null) {
      tenantSelector = previousTenant;
      sessionStorage.setItem('slipsmart-tenant', previousTenant);
      sessionStorage.removeItem('slipsmart-previous-tenant');
    }
  }

  function applyTheme() {
    theme = 'light';
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('slipsmart-theme', theme);
  }

  applyTheme(theme);

  function applyBranding(branding) {
    if (typeof branding === 'string') {
      try {
        branding = JSON.parse(branding);
      } catch {
        return;
      }
    }
    if (!branding || typeof branding !== 'object' || Array.isArray(branding)) return;
    const primary = branding.primaryColor || branding.primary_color || branding.primary;
    if (typeof primary === 'string' && CSS.supports('color', primary)) {
      document.documentElement.style.setProperty('--ss-primary', primary);
      document.documentElement.style.setProperty('--ss-accent', primary);
    }

    const brandName = branding.name || branding.siteName || branding.site_name;
    const logoUrl = branding.logoUrl || branding.logo_url || branding.logo;
    if (typeof brandName === 'string' && brandName.trim()) {
      document.querySelectorAll('[data-ss-brand-name]').forEach((el) => {
        el.textContent = brandName.trim();
      });
    }
    if (typeof logoUrl === 'string' && logoUrl.trim()) {
      const safeLogoUrl = logoUrl.trim();
      if (!/^(https?:\/\/|\/(?!\/))/.test(safeLogoUrl)) return;
      document.querySelectorAll('[data-ss-brand-logo]').forEach((el) => {
        const image = document.createElement('img');
        image.src = safeLogoUrl;
        image.alt = brandName || 'Logo';
        image.className = 'ss-brand-logo';
        el.replaceChildren(image);
      });
    }
  }

  async function initFirebase(cfg) {
    if (!cfg.firebaseConfigured) return;
    if (!window.firebase) {
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app-compat.js';
        script.onload = resolve;
        script.onerror = () => reject(new Error('Could not load Firebase.'));
        document.head.appendChild(script);
      });
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth-compat.js';
        script.onload = resolve;
        script.onerror = () => reject(new Error('Could not load Firebase Auth.'));
        document.head.appendChild(script);
      });
    }
    if (!firebase.apps.length) firebase.initializeApp(cfg.firebaseConfig);
    window.firebaseAuth = firebase.auth();
    await new Promise((resolve) => window.firebaseAuth.onAuthStateChanged(resolve));
    firebaseReady = true;
  }

  async function api(path, { method = 'GET', body, form } = {}) {
    const opts = { method, headers: {}, credentials: 'same-origin' };
    if (tenantSelector && (isDevelopmentHost() || tenantPathSlug)) {
      opts.headers['X-Tenant-ID'] = tenantSelector;
    }
    if (impersonationToken && !path.startsWith('/api/superadmin/')) {
      opts.headers['X-Impersonate-Tenant'] = impersonationToken;
    }
    if (firebaseReady && window.firebaseAuth.currentUser) {
      opts.headers.Authorization = `Bearer ${await window.firebaseAuth.currentUser.getIdToken()}`;
    }
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    if (form) opts.body = form;
    const res = await fetch(path, opts);
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON response */ }
    if (!res.ok) {
      if (opts.headers['X-Impersonate-Tenant'] && [401, 403].includes(res.status)) {
        clearImpersonation();
        renderNav();
      }
      if (res.status === 401 && firebaseReady && window.firebaseAuth.currentUser) {
        await window.firebaseAuth.signOut();
      }
      throw new Error((data && data.error) || `Request failed (${res.status})`);
    }
    if (path.match(/^\/api\/superadmin\/tenants\/[^/]+\/impersonate$/) && data?.impersonationToken) {
      if (!impersonationToken) {
        sessionStorage.setItem('slipsmart-previous-tenant', tenantSelector);
      }
      impersonationToken = data.impersonationToken;
      sessionStorage.setItem('slipsmart-impersonation-token', impersonationToken);
      renderNav();
    }
    return data;
  }

  async function apiBlob(path) {
    const opts = { method: 'GET', headers: {}, credentials: 'same-origin' };
    if (tenantSelector && (isDevelopmentHost() || tenantPathSlug)) {
      opts.headers['X-Tenant-ID'] = tenantSelector;
    }
    if (impersonationToken && !path.startsWith('/api/superadmin/')) {
      opts.headers['X-Impersonate-Tenant'] = impersonationToken;
    }
    if (firebaseReady && window.firebaseAuth.currentUser) {
      opts.headers.Authorization = `Bearer ${await window.firebaseAuth.currentUser.getIdToken()}`;
    }
    const res = await fetch(path, opts);
    if (!res.ok) {
      let message = `Request failed (${res.status})`;
      try {
        const data = await res.json();
        message = data.error || message;
      } catch {
        // The response was not JSON.
      }
      throw new Error(message);
    }
    return res.blob();
  }

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const ghs = (n) => `₵${Number(n || 0).toFixed(2)}`;

  function tenantUrl(path) {
    if (!tenantPathSlug) return path;
    const url = new URL(path, window.location.origin);
    if (url.origin !== window.location.origin || url.pathname.startsWith('/t/')) return path;
    return `/t/${encodeURIComponent(tenantPathSlug)}${url.pathname === '/' ? '/' : url.pathname}${url.search}${url.hash}`;
  }

  function rewriteTenantLinks(root = document) {
    if (!tenantPathSlug) return;
    const anchors = root.matches?.('a[href^="/"]')
      ? [root, ...root.querySelectorAll('a[href^="/"]')]
      : root.querySelectorAll?.('a[href^="/"]') || [];
    anchors.forEach((anchor) => {
      const href = anchor.getAttribute('href');
      if (!href || href.startsWith('/t/') || /^\/(?:api|js|css|assets)\//.test(href)) return;
      anchor.setAttribute('href', tenantUrl(href));
    });
  }

  rewriteTenantLinks();
  if (tenantPathSlug && document.body) {
    new MutationObserver((records) => {
      records.forEach((record) => record.addedNodes.forEach((node) => {
        if (node.nodeType === Node.ELEMENT_NODE) rewriteTenantLinks(node);
      }));
    }).observe(document.body, { childList: true, subtree: true });
  }

  const fmtTime = (iso) =>
    iso
      ? new Date(iso).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
      : '—';

  function toast(message, type = 'success') {
    let holder = document.getElementById('ss-toasts');
    if (!holder) {
      holder = document.createElement('div');
      holder.id = 'ss-toasts';
      holder.className = 'toast-container position-fixed top-0 end-0 p-3';
      document.body.appendChild(holder);
    }
    const el = document.createElement('div');
    el.className = `toast align-items-center text-bg-${type} border-0`;
    el.innerHTML = `<div class="d-flex"><div class="toast-body">${esc(message)}</div>
      <button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button></div>`;
    holder.appendChild(el);
    const t = new bootstrap.Toast(el, { delay: 4000 });
    t.show();
    el.addEventListener('hidden.bs.toast', () => el.remove());
  }

  function renderNav() {
    const page = document.body.dataset.page || '';
    document.querySelector('nav.ss-nav')?.remove();
    document.querySelector('.ss-impersonation-banner')?.remove();
    const link = (href, label, key) =>
      `<li class="nav-item"><a class="nav-link ${page === key ? 'active' : ''}" href="${tenantUrl(href)}">${label}</a></li>`;
    const isSuperadmin = me?.role === 'superadmin';
    const isSubadmin = me?.role === 'subadmin';
    const hasAdminAccess = Boolean(me && (me.is_admin || isSuperadmin || isSubadmin));
    const adminNavLink = hasAdminAccess ? link('/admin.html', 'Admin', 'admin') : '';
    const superadminNavLink = isSuperadmin ? link('/superadmin.html', 'Superadmin', 'superadmin') : '';

    let right;
    if (me) {
      const balance = Number(me.balance || 0) / 100;
      const wallet = `<a href="${tenantUrl('/account.html')}" class="btn btn-sm ss-wallet-chip">
        <span>Balance</span><strong>${balance.toFixed(2)}</strong>
      </a>`;
      const deposit = me.status === 'active'
        ? `<a href="${tenantUrl('/account.html')}#deposit" class="btn btn-sm ss-deposit-btn"><i class="bi bi-plus-lg"></i> Deposit</a>`
        : `<button type="button" class="btn btn-sm ss-deposit-btn" id="ss-activate-account">Activate account</button>`;
      const admin = hasAdminAccess ? `<li><a class="dropdown-item" href="${tenantUrl('/admin.html')}"><i class="bi bi-speedometer2"></i> Admin</a></li>` : '';
      const superadmin = isSuperadmin ? `<li><a class="dropdown-item" href="${tenantUrl('/superadmin.html')}"><i class="bi bi-shield-lock"></i> Superadmin</a></li>` : '';
      right = `${wallet}${deposit}
        <div class="dropdown">
          <a class="btn btn-outline-light btn-sm dropdown-toggle" href="#" data-bs-toggle="dropdown">
            <i class="bi bi-person-circle"></i> ${esc(me.name.split(' ')[0])}
          </a>
          <ul class="dropdown-menu dropdown-menu-end">
            <li><a class="dropdown-item" href="${tenantUrl('/account.html')}"><i class="bi bi-wallet2"></i> Wallet & KYC</a></li>
            ${admin}
            ${superadmin}
            <li><hr class="dropdown-divider"></li>
            <li><a class="dropdown-item" href="#" id="ss-logout"><i class="bi bi-box-arrow-right"></i> Log out</a></li>
          </ul>
        </div>`;
    } else {
      right = `<a href="${tenantUrl('/login.html')}" class="btn btn-outline-light btn-sm me-2">Log in</a>
               <a href="${tenantUrl('/register.html')}" class="btn btn-success btn-sm">Sign up</a>`;
    }

    const nav = document.createElement('nav');
    nav.className = 'navbar navbar-expand-lg navbar-dark ss-nav sticky-top';
    nav.innerHTML = `
      <div class="container">
        <a class="navbar-brand fw-bold" href="${tenantUrl('/')}"><span data-ss-brand-logo><i class="bi bi-ticket-perforated-fill text-success"></i></span> <span data-ss-brand-name>SlipSmart</span></a>
        <button class="navbar-toggler" type="button" data-bs-toggle="collapse" data-bs-target="#ssNav" aria-controls="ssNav" aria-expanded="false" aria-label="Toggle navigation"><i class="bi bi-list"></i></button>
        <div class="collapse navbar-collapse" id="ssNav">
          <ul class="navbar-nav me-auto">
            ${link('/', 'Home', 'home')}
            ${link('/matches.html', 'Matches', 'matches')}
            ${link('/slips.html', 'My Bets', 'slips')}
            ${link('/ai-odds.html', 'Booking Code', 'ai')}
            ${adminNavLink}
            ${superadminNavLink}
          </ul>
          <div class="d-flex align-items-center gap-1">
            ${right}
          </div>
        </div>
      </div>`;
    document.body.prepend(nav);
    applyBranding(me?.branding_json || branding);

    if (impersonationToken) {
      const banner = document.createElement('div');
      banner.className = 'ss-impersonation-banner alert alert-warning d-flex justify-content-center align-items-center gap-3 rounded-0 mb-0';
      banner.setAttribute('role', 'status');
      banner.innerHTML = '<span><i class="bi bi-person-bounding-box"></i> Impersonation is active</span><button class="btn btn-sm btn-outline-dark" id="ss-exit-impersonation" type="button">Exit impersonation</button>';
      nav.after(banner);
      document.getElementById('ss-exit-impersonation').addEventListener('click', async () => {
        await stopImpersonating();
      });
    }

    document.getElementById('ss-activate-account')?.addEventListener('click', async () => {
      try {
        await startRegistrationPayment();
        await refreshMe();
      } catch (err) {
        toast(err.message, 'danger');
      }
    });

    const logout = document.getElementById('ss-logout');
    if (logout) {
      logout.addEventListener('click', async (e) => {
        e.preventDefault();
        clearImpersonation();
        if (firebaseReady && window.firebaseAuth.currentUser) await window.firebaseAuth.signOut();
        await api('/api/auth/logout', { method: 'POST' });
        location.href = tenantUrl('/');
      });
    }
  }

  function renderFooter() {
    const footer = document.createElement('footer');
    footer.className = 'ss-footer text-center text-lg-start mt-5';
    footer.innerHTML = `
      <div class="container py-4">
        <div class="row">
          <div class="col-lg-6 mb-3">
            <h6 class="fw-bold"><span data-ss-brand-logo><i class="bi bi-ticket-perforated-fill text-success"></i></span> <span data-ss-brand-name>SlipSmart</span></h6>
            <p class="small mb-1">Football betting with secure Paystack payments and clear account records.</p>
            <p class="small text-secondary mb-0">Bet responsibly. You must be 18 or older to use this service.</p>
          </div>
          <div class="col-lg-6 mb-3 text-lg-end">
            <p class="small text-secondary mb-2"><i class="bi bi-shield-exclamation"></i> Strictly 18+. Gambling can be addictive — only stake what you can afford to lose.</p>
            <a class="small me-3" href="${tenantUrl('/slips.html')}">My bets</a>
            <a class="small me-3" href="${tenantUrl('/ai-odds.html')}">Booking code</a>
            <a class="small" href="${tenantUrl('/matches.html')}">Matches</a>
          </div>
        </div>
        <p class="small text-secondary text-center mb-0">© ${new Date().getFullYear()} SlipSmart. All rights reserved. Built by <a href="https://godport.lawrencecollege.org" target="_blank" rel="noopener noreferrer">Apex Labs</a>.</p>
      </div>`;
    document.body.appendChild(footer);
    applyBranding(me?.branding_json || branding);
  }

  async function refreshMe() {
    const res = await api('/api/auth/me');
    me = res.user;
    branding = res.branding_json || me?.branding_json || null;
    document.querySelector('nav.ss-nav')?.remove();
    document.querySelector('.ss-impersonation-banner')?.remove();
    renderNav();
    applyBranding(me?.branding_json || branding);
    return me;
  }

  async function stopImpersonating() {
    clearImpersonation();
    return refreshMe();
  }

  function requireLogin() {
    if (me) return true;
    const next = encodeURIComponent(location.pathname + location.search);
    location.href = tenantUrl(`/login.html?next=${next}`);
    return false;
  }

  async function startPaystackCheckout(initializePath, body = {}) {
    const ref = await api(initializePath, { method: 'POST', body });
    if (!window.PaystackPop || typeof window.PaystackPop.setup !== 'function') {
      throw new Error('Paystack checkout could not load. Disable ad blockers and refresh the page.');
    }
    return new Promise((resolve) => {
      const handler = window.PaystackPop.setup({
        key: config.paystackPublicKey,
        email: me.email,
        amount: ref.amount,
        currency: ref.currency,
        ref: ref.reference,
        callback: (response) => {
          (async () => {
            try {
              const result = await api('/api/payments/verify/' + encodeURIComponent(response.reference));
              await refreshMe();
              resolve(result);
            } catch (err) {
              alert(err.message);
              resolve(null);
            }
          })();
        },
        onClose: () => resolve(null),
      });
      handler.openIframe();
    });
  }

  async function startRegistrationPayment() {
    if (!requireLogin()) return null;
    return startPaystackCheckout('/api/registration/initialize');
  }

  async function startDepositPayment(amount) {
    if (!requireLogin()) return null;
    return startPaystackCheckout('/api/wallet/deposit/initialize', { amount });
  }

  // Creates a pending purchase and opens the Paystack checkout.
  async function startPayment({ type, slipId, packId }) {
    if (!requireLogin()) return null;
    const ref = await api('/api/payments/reference', { method: 'POST', body: { type, slipId, packId } });

    if (!ref.paystackEnabled) {
      alert('Online payments are not configured yet.');
      return null;
    }

    return new Promise((resolve) => {
      try {
        if (!window.PaystackPop || typeof window.PaystackPop.setup !== 'function') {
          throw new Error('Paystack checkout could not load. Disable ad blockers and refresh the page.');
        }
        const handler = window.PaystackPop.setup({
          key: ref.paystackPublicKey,
          email: me.email,
          amount: ref.amountPesewas,
          currency: ref.currency,
          ref: ref.reference,
          callback: (response) => {
            (async () => {
              try {
                const v = await api('/api/payments/verify/' + encodeURIComponent(response.reference));
                await refreshMe();
                resolve(v);
              } catch (err) {
                alert(err.message);
                resolve(null);
              }
            })();
          },
          onClose: () => resolve(null),
        });
        handler.openIframe();
      } catch (err) {
        alert(err.message || 'Unable to open Paystack checkout.');
        resolve(null);
      }
    });
  }

  let initPromise = null;
  function init() {
    if (!initPromise) {
      initPromise = (async () => {
        const cfg = await api('/api/config');
        config = cfg;
        await initFirebase(cfg);
        const meRes = await api('/api/auth/me');
        me = meRes.user;
        branding = meRes.branding_json || me?.branding_json || null;
        renderNav();
        renderFooter();
      })();
    }
    return initPromise;
  }

  return {
    init,
    api,
    apiBlob,
    get firebaseReady() { return firebaseReady; },
    esc,
    ghs,
    fmtTime,
    tenantUrl,
    toast,
    refreshMe,
    requireLogin,
    startPayment,
    startRegistrationPayment,
    startDepositPayment,
    clearImpersonation,
    stopImpersonating,
    get me() { return me; },
    get config() { return config; },
  };
})();

document.addEventListener('DOMContentLoaded', () => SS.init());
