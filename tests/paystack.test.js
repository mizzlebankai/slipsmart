const test = require('node:test');
const assert = require('node:assert/strict');

test('Paystack accepts matching live or test keys', () => {
  process.env.PAYSTACK_SECRET_KEY = 'sk_live_example';
  process.env.PAYSTACK_PUBLIC_KEY = 'pk_live_example';
  delete require.cache[require.resolve('../src/services/paystack')];
  assert.equal(require('../src/services/paystack').isConfigured(), true);

  process.env.PAYSTACK_SECRET_KEY = 'sk_test_example';
  process.env.PAYSTACK_PUBLIC_KEY = 'pk_test_example';
  delete require.cache[require.resolve('../src/services/paystack')];
  assert.equal(require('../src/services/paystack').isConfigured(), true);

  process.env.PAYSTACK_SECRET_KEY = 'sk_live_example';
  process.env.PAYSTACK_PUBLIC_KEY = 'pk_test_example';
  delete require.cache[require.resolve('../src/services/paystack')];
  assert.equal(require('../src/services/paystack').isConfigured(), false);
});
