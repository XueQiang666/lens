import assert from 'node:assert/strict';
import { test } from 'node:test';

import { redactAccountText } from '../src/accounts/redact.mjs';

test('account redaction removes bearer values, key-value secrets and URL credentials', () => {
  const input = 'Authorization: Bearer TEST_SECRET_CANARY token=abc password=def https://user:pass@example.test/path?api_key=xyz';
  const output = redactAccountText(input);
  assert.equal(output.includes('TEST_SECRET_CANARY'), false);
  assert.equal(output.includes('abc'), false);
  assert.equal(output.includes('def'), false);
  assert.equal(output.includes('pass'), false);
  assert.equal(output.includes('xyz'), false);
});

test('D163 redaction covers bare provider tokens and PEM private keys', () => {
  const input = [
    'key sk-abcdefghijklmnop1234567890',
    'github ghp_abcdefghijklmnopqrstuvwxyz1234567890',
    'aws AKIAABCDEFGHIJKLMNOP',
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEA1234',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const output = redactAccountText(input);
  assert.ok(!output.includes('sk-abcdefghijklmnop'));
  assert.ok(!output.includes('ghp_abcdefghijklmnop'));
  assert.ok(!output.includes('AKIAABCDEFGHIJKLMNOP'));
  assert.ok(!output.includes('MIIEowIBAAKCAQEA1234'));
  assert.match(output, /\[redacted private key\]/);
});

test('account redaction covers secret key variants and prefixed object keys', () => {
  const input = 'secret_key=TEST_SECRET_CANARY_A private_key=TEST_SECRET_CANARY_B x-api-token=TEST_SECRET_CANARY_C session_token=TEST_SECRET_CANARY_D';
  const output = redactAccountText(input);
  for (const canary of ['TEST_SECRET_CANARY_A', 'TEST_SECRET_CANARY_B', 'TEST_SECRET_CANARY_C', 'TEST_SECRET_CANARY_D']) {
    assert.equal(output.includes(canary), false);
  }
  assert.equal(redactAccountText({ x_api_token: 'TEST_SECRET_CANARY' }).x_api_token, '[redacted]');
});
test('account redaction recursively sanitizes objects without mutating the input', () => {
  const input = { nested: { authorization: 'Bearer TEST_SECRET_CANARY' }, count: 2 };
  const output = redactAccountText(input);
  assert.equal(output.nested.authorization.includes('TEST_SECRET_CANARY'), false);
  assert.equal(output.count, 2);
  assert.equal(input.nested.authorization.includes('TEST_SECRET_CANARY'), true);
});
