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

test('account redaction recursively sanitizes objects without mutating the input', () => {
  const input = { nested: { authorization: 'Bearer TEST_SECRET_CANARY' }, count: 2 };
  const output = redactAccountText(input);
  assert.equal(output.nested.authorization.includes('TEST_SECRET_CANARY'), false);
  assert.equal(output.count, 2);
  assert.equal(input.nested.authorization.includes('TEST_SECRET_CANARY'), true);
});
