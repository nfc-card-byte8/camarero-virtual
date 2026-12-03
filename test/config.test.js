import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tableToken } from '../src/db.js';
import { createPayments } from '../src/payments.js';

test('con TABLE_SECRET los códigos de mesa son fijos (las tarjetas NFC no cambian)', () => {
  assert.equal(tableToken(3, 'secreto'), tableToken(3, 'secreto'));
  assert.notEqual(tableToken(3, 'secreto'), tableToken(4, 'secreto'));
  assert.notEqual(tableToken(3, 'secreto'), tableToken(3, 'otro'));
  assert.notEqual(tableToken(3, ''), tableToken(3, ''));
});

test('pago simulado: en producción solo con DEMO_PAYMENTS=true y sin Stripe', () => {
  assert.equal(createPayments({ NODE_ENV: 'production' }).demo, false);
  assert.equal(createPayments({ NODE_ENV: 'production' }).cardAvailable, false);
  assert.equal(createPayments({ NODE_ENV: 'production', DEMO_PAYMENTS: 'true' }).demo, true);
  assert.equal(createPayments({ NODE_ENV: 'production', DEMO_PAYMENTS: 'true', STRIPE_SECRET_KEY: 'sk_test_x' }).demo, false);
  assert.equal(createPayments({}).demo, true);
});
