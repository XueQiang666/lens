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
  // Values are uniform filler that matches the redaction shapes (sk-/ghp_/AKIA)
  // without resembling real credentials, so publishing cannot trip scanners.
  const bareKey = `sk-${'a'.repeat(24)}`;
  const githubToken = `ghp_${'a'.repeat(36)}`;
  const awsKeyId = `AKIA${'A'.repeat(16)}`;
  const input = [
    `key ${bareKey}`,
    `github ${githubToken}`,
    `aws ${awsKeyId}`,
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEA1234',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const output = redactAccountText(input);
  assert.ok(!output.includes(bareKey), 'bare sk- token is redacted');
  assert.ok(!output.includes(githubToken), 'bare ghp_ token is redacted');
  assert.ok(!output.includes(awsKeyId), 'bare AKIA key id is redacted');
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
