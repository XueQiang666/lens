import assert from 'node:assert/strict';
import { test } from 'node:test';

import { nextAccountStatus } from '../src/accounts/authorization.mjs';

test('account authorization allows pending, refresh, expiry and revoke transitions', () => {
  assert.equal(nextAccountStatus('pending', 'authorize'), 'authorized');
  assert.equal(nextAccountStatus('authorized', 'refresh'), 'authorized');
  assert.equal(nextAccountStatus('authorized', 'expire'), 'expired');
  assert.equal(nextAccountStatus('expired', 'refresh'), 'authorized');
  assert.equal(nextAccountStatus('expired', 'revoke'), 'revoked');
});

test('account authorization rejects invalid or terminal transitions', () => {
  assert.throws(() => nextAccountStatus('pending', 'refresh'), /invalid account authorization transition/);
  assert.throws(() => nextAccountStatus('revoked', 'authorize'), /invalid account authorization transition/);
  assert.throws(() => nextAccountStatus('unknown', 'authorize'), /invalid account status/);
  assert.throws(() => nextAccountStatus('pending', 'toString'), /invalid account authorization transition/);
  assert.throws(() => nextAccountStatus('pending', '__proto__'), /invalid account authorization transition/);
});
