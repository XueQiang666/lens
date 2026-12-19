import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildOffsiteSyncArgs, runOffsiteSync } from '../desktop/offsite-run.mjs';

test('offsite sync child args target the resolved repo/staging and request JSON', () => {
  const args = buildOffsiteSyncArgs({
    repo: 'https://gitee.com/you/lens-data-private.git',
    branch: 'main',
    keep: 4,
    stagingDir: 'C:/Users/me/.lens/offsite',
  });
  assert.deepEqual(args, [
    'backup', 'sync', '--json',
    '--repo', 'https://gitee.com/you/lens-data-private.git',
    '--branch', 'main', '--keep', '4',
    '--staging', 'C:/Users/me/.lens/offsite',
  ]);
});

test('offsite sync runs in a child node process and keeps the passphrase out of argv', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-offsite-run-'));
  try {
    const script = join(dir, 'child.mjs');
    writeFileSync(script, `process.stdout.write(JSON.stringify({
      ok: true,
      argv: process.argv.slice(2),
      hasEnv: process.env.LENS_BACKUP_PASSPHRASE === 'child-passphrase-0123456789',
      nodeMode: process.env.ELECTRON_RUN_AS_NODE === '1'
    }));`);
    const result = await runOffsiteSync({
      cliEntry: script,
      nodeBinary: process.execPath,
      args: ['backup', 'sync', '--json'],
      passphrase: 'child-passphrase-0123456789',
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.result.argv, ['backup', 'sync', '--json']);
    assert.equal(result.result.hasEnv, true);
    assert.equal(result.result.nodeMode, true);
    assert.equal(result.result.argv.includes('child-passphrase-0123456789'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('offsite sync surfaces the last stderr lines on a failed child exit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-offsite-run-fail-'));
  try {
    const script = join(dir, 'fail.mjs');
    writeFileSync(script, `process.stderr.write('first line\\nError: git push failed: rejected\\n'); process.exit(2);`);
    const result = await runOffsiteSync({
      cliEntry: script,
      nodeBinary: process.execPath,
      args: ['backup', 'sync', '--json'],
      passphrase: 'child-passphrase-0123456789',
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'offsite_sync_failed');
    assert.match(result.error, /git push failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('offsite sync reports a spawn error instead of hanging', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-offsite-run-spawn-'));
  try {
    const result = await runOffsiteSync({
      cliEntry: join(dir, 'missing.mjs'),
      nodeBinary: join(dir, 'missing-node-binary'),
      args: ['backup', 'sync', '--json'],
      passphrase: 'child-passphrase-0123456789',
    });
    assert.equal(result.ok, false);
    assert.ok(result.code);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
