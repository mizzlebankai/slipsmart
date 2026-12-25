document.addEventListener('DOMContentLoaded', async () => {
  await SS.init();

  if (!SS.me) {
    document.getElementById('login-prompt').classList.remove('d-none');
    return;
  }
  document.getElementById('account-app').classList.remove('d-none');

  document.getElementById('acc-name').textContent = SS.me.name;
  document.getElementById('acc-email').textContent = SS.me.email;
  const errorBox = document.getElementById('wallet-error');
  async function loadWallet() {
    const wallet = await SS.api('/api/wallet');
    document.getElementById('acc-balance').textContent = (wallet.balance / 100).toFixed(2);
    document.getElementById('acc-kyc').textContent = `KYC ${wallet.kycStatus}`;
    document.getElementById('ledger-rows').innerHTML = wallet.entries.length
      ? wallet.entries.map((entry) => `<tr>
          <td>${SS.esc(entry.type)}</td>
          <td class="small text-secondary">${SS.esc(entry.reference)}</td>
          <td class="text-end">${(entry.amount / 100).toFixed(2)}</td>
          <td class="text-end">${(entry.balance_after / 100).toFixed(2)}</td>
        </tr>`).join('')
      : '<tr><td colspan="4" class="text-secondary">No ledger entries yet.</td></tr>';
  }
  await loadWallet();

  document.getElementById('deposit-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const amountGhs = Number(document.getElementById('deposit-amount').value);
      await SS.startDepositPayment(Math.round(amountGhs * 100));
      await loadWallet();
    } catch (err) {
      errorBox.textContent = err.message;
      errorBox.classList.remove('d-none');
    }
  });

  document.getElementById('withdraw-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const amountGhs = Number(document.getElementById('withdraw-amount').value);
      await SS.api('/api/withdrawals', {
        method: 'POST',
        body: { amount: Math.round(amountGhs * 100) },
      });
      await loadWallet();
    } catch (err) {
      errorBox.textContent = err.message;
      errorBox.classList.remove('d-none');
    }
  });

  document.getElementById('kyc-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const form = new FormData();
      form.append('fullName', document.getElementById('kyc-full-name').value);
      form.append('dateOfBirth', document.getElementById('kyc-dob').value);
      form.append('documentType', document.getElementById('kyc-document-type').value);
      form.append('document', document.getElementById('kyc-document').files[0]);
      form.append('consent', document.getElementById('kyc-consent').checked ? 'true' : 'false');
      await SS.api('/api/kyc', { method: 'POST', form });
      await loadWallet();
      document.getElementById('kyc-form').reset();
      errorBox.className = 'alert alert-success mt-3 mb-0';
      errorBox.textContent = 'KYC document submitted. An administrator will review it.';
      errorBox.classList.remove('d-none');
    } catch (err) {
      errorBox.textContent = err.message;
      errorBox.classList.remove('d-none');
    }
  });
});
