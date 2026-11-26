import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { clearServeAuth, readServeAuth, writeServeAuth } from '../src/realtime/auth-token.mjs';

const TOKEN = 'token-0123456789abcdef0123456789abcdef';

test('D35 boot credential file is local, port-bound and cleared only by its owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-auth-token-'));
  try {
    const path = writeServeAuth(dir, { version: 1, port: 8787, token: TOKEN, bootId: 'boot-a', pid: process.pid, dbPath: join(dir, 'lens.db') });
    assert.equal(path, join(dir, 'serve-auth.json'));
    assert.equal(readServeAuth(dir, { port: 8787 }).token, TOKEN);
    assert.equal(readServeAuth(dir, { port: 8787 }).dbPath, join(dir, 'lens.db'));
    assert.equal(readServeAuth(dir, { port: 8788 }), null);
    if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(clearServeAuth(dir, 'other-token'), false);
    assert.equal(readServeAuth(dir).token, TOKEN);
    assert.equal(clearServeAuth(dir, TOKEN), true);
    assert.equal(readServeAuth(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D35 malformed credential files fail closed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-auth-token-bad-'));
  try {
    writeFileSync(join(dir, 'serve-auth.json'), '{half', 'utf8');
    assert.equal(readServeAuth(dir), null);
    writeFileSync(join(dir, 'serve-auth.json'), JSON.stringify({ version: 1, port: 8787, token: 'short' }), 'utf8');
    assert.equal(readServeAuth(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
