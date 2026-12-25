const crypto = require('crypto');

const SECRET = process.env.PAYSTACK_SECRET_KEY;
const PUBLIC = process.env.PAYSTACK_PUBLIC_KEY;

function isConfigured() {
  const secretMode = SECRET?.startsWith('sk_live_')
    ? 'live'
    : SECRET?.startsWith('sk_test_') ? 'test' : null;
  const publicMode = PUBLIC?.startsWith('pk_live_')
    ? 'live'
    : PUBLIC?.startsWith('pk_test_') ? 'test' : null;
  return Boolean(secretMode && secretMode === publicMode);
}

async function verifyTransaction(reference) {
  const res = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  });
  if (!res.ok) throw new Error(`Paystack verify failed with status ${res.status}`);
  const data = await res.json();
  if (!data.status) throw new Error(`Paystack error: ${data.message || 'unknown'}`);
  return data.data;
}

async function initializeTransaction({ email, amount, currency, reference, callbackUrl }) {
  if (!isConfigured()) throw new Error('Paystack is not configured.');
  const res = await fetch('https://api.paystack.co/transaction/initialize', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${SECRET}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      email,
      amount,
      currency,
      reference,
      callback_url: callbackUrl,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.status) throw new Error(data.message || `Paystack initialize failed with status ${res.status}`);
  return data.data;
}

async function createTransfer({ amount, currency, reference, recipientCode }) {
  if (!isConfigured()) throw new Error('Paystack is not configured.');
  if (!recipientCode) throw new Error('A Paystack recipient code is required.');
  const res = await fetch('https://api.paystack.co/transfer', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${SECRET}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      source: 'balance',
      amount,
      currency,
      reference,
      recipient: recipientCode,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.status) throw new Error(data.message || `Paystack transfer failed with status ${res.status}`);
  return data.data;
}

function verifyWebhookSignature(rawBody, signature) {
  if (!SECRET || !signature) return false;
  const hash = crypto.createHmac('sha512', SECRET).update(rawBody).digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(signature));
  } catch {
    return false;
  }
}

function newReference(prefix) {
  return `${prefix}-${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
}

module.exports = {
  isConfigured,
  verifyTransaction,
  initializeTransaction,
  createTransfer,
  verifyWebhookSignature,
  newReference,
};
