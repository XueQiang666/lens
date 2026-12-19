import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildOffsiteSyncArgs, formatSyncFailure, runOffsiteSync } from '../desktop/offsite-run.mjs';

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

test('offsite sync surfaces the real error message instead of only stack frames', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-offsite-run-fail-'));
  try {
    const script = join(dir, 'fail.mjs');
    writeFileSync(script, `process.stderr.write([
      'OffsiteError: git push failed: rejected (protected branch)',
      '    at publishRollingState (file:///C:/Program%20Files/Lens/resources/app.asar.unpacked/src/store/offsite-sync.mjs:10:1)',
      '    at commandBackup (file:///C:/Program%20Files/Lens/resources/app.asar.unpacked/src/cli.mjs:1350:1)',
      '    at async main (file:///C:/Program%20Files/Lens/resources/app.asar.unpacked/src/cli.mjs:1510:3)',
      '    at async file:///C:/Program%20Files/Lens/resources/app.asar.unpacked/src/cli.mjs:1513:1',
      '    at ModuleJob.run (node:internal/modules/esm/module_job:561:25)',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)',
    ].join('\\n')); process.exit(2);`);
    const result = await runOffsiteSync({
      cliEntry: script,
      nodeBinary: process.execPath,
      args: ['backup', 'sync', '--json'],
      passphrase: 'child-passphrase-0123456789',
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'offsite_sync_failed');
    assert.match(result.error, /git push failed: rejected/);
    assert.doesNotMatch(result.error, /^at /);
    assert.match(result.detail, /ModuleJob\.run/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formatSyncFailure keeps plain stderr tails and falls back for empty output', () => {
  assert.equal(formatSyncFailure('first\nsecond\nthird\nfourth', '', 1), 'second | third | fourth');
  assert.equal(formatSyncFailure('', '', 7), 'backup sync exited with code 7');
  assert.match(formatSyncFailure('TypeError: boom\n    at x (a.mjs:1:1)', '', 1), /^TypeError: boom \| at x/);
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
