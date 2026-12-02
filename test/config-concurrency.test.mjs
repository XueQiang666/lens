import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { saveAlertsConfig, saveModelMappings, saveRealtimeConfig, saveSourceEnabled } from '../src/config.mjs';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFiles(paths, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!paths.every((path) => existsSync(path)) && Date.now() < deadline) await wait(20);
  assert.ok(paths.every((path) => existsSync(path)), 'children must reach the start barrier');
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'lens-config-concurrency-'));
  const configPath = join(root, 'lens.config.json');
  writeFileSync(configPath, '{}\n', 'utf8');
  return { root, configPath, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function concurrentWrites(configPath, actions) {
  const root = join(configPath, '..');
  const start = join(root, 'start');
  const children = actions.map((action, index) => {
    const ready = join(root, `ready-${index}`);
    const script = `
      import { existsSync, writeFileSync } from 'node:fs';
      const config = await import(process.argv[1]);
      writeFileSync(process.argv[4], 'ready');
      const sleeper = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(process.argv[3])) Atomics.wait(sleeper, 0, 0, 20);
      const action = JSON.parse(process.argv[5]);
      if (action.kind === 'source') config.saveSourceEnabled(process.argv[2], action.source, action.enabled);
      if (action.kind === 'alerts') config.saveAlertsConfig(process.argv[2], action.patch);
      if (action.kind === 'realtime') config.saveRealtimeConfig(process.argv[2], action.patch);
      if (action.kind === 'mappings') config.saveModelMappings(process.argv[2], action.mappings);
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script,
      new URL('../src/config.mjs', import.meta.url).href, configPath, start, ready, JSON.stringify(action),
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stderr.on('data', () => {});
    return { child, ready };
  });
  // Attach the exit listeners before releasing the barrier. A child that
  // finishes between `start` being written and `once('exit')` being registered
  // would leave the await pending forever, which node:test reports as
  // "Promise resolution is still pending".
  const exits = children.map(({ child }) => new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(stderr || `child exited ${code}`)));
  }));
  try {
    await waitForFiles(children.map((entry) => entry.ready));
    writeFileSync(start, 'go');
    await Promise.all(exits);
  } finally {
    for (const { child } of children) if (child.exitCode === null) child.kill();
    await Promise.allSettled(exits);
  }
}

test('D38 concurrent source and alert writes merge instead of clobbering', async () => {
  const ctx = fixture();
  try {
    await concurrentWrites(ctx.configPath, [
      { kind: 'source', source: 'zcode', enabled: false },
      { kind: 'alerts', patch: { muted: true } },
    ]);
    const saved = JSON.parse(readFileSync(ctx.configPath, 'utf8'));
    assert.equal(saved.sources.zcode.enabled, false);
    assert.equal(saved.alerts.muted, true);
  } finally {
    ctx.cleanup();
  }
});

test('D38 different sources, mappings and realtime fields survive concurrent writers', async () => {
  const ctx = fixture();
  try {
    await concurrentWrites(ctx.configPath, [
      { kind: 'source', source: 'zcode', enabled: false },
      { kind: 'source', source: 'fixture', enabled: true },
      { kind: 'mappings', mappings: [{ source: 'qoder', raw: 'shared', model: 'vendor/model' }] },
      { kind: 'realtime', patch: { idleIntervalMs: 2000 } },
    ]);
    const saved = JSON.parse(readFileSync(ctx.configPath, 'utf8'));
    assert.equal(saved.sources.zcode.enabled, false);
    assert.equal(saved.sources.fixture.enabled, true);
    assert.equal(saved.modelMappings[0].model, 'vendor/model');
    assert.equal(saved.realtime.idleIntervalMs, 2000);
  } finally {
    ctx.cleanup();
  }
});

test('D38 a crashed lock owner is recovered and corrupt config is never overwritten', async () => {
  const ctx = fixture();
  let child = null;
  try {
    const ready = join(ctx.root, 'lock-ready');
    const script = `
      import { writeFileSync } from 'node:fs';
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[2]);
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('CREATE TABLE IF NOT EXISTS config_lock (id INTEGER PRIMARY KEY CHECK(id = 1))');
      db.exec('BEGIN IMMEDIATE');
      writeFileSync(process.argv[3], 'held');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
    `;
    child = spawn(process.execPath, ['--input-type=module', '-e', script, `${ctx.configPath}.lock.sqlite`, ready], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stderr.on('data', () => {});
    await waitForFiles([ready]);
    child.kill('SIGKILL');
    // SIGKILL can land before the listener is attached; re-check the exit state
    // instead of waiting for an event that has already fired.
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once('exit', resolve);
    });
    child = null;
    saveSourceEnabled(ctx.configPath, 'zcode', false);
    assert.equal(JSON.parse(readFileSync(ctx.configPath, 'utf8')).sources.zcode.enabled, false);

    const corrupt = '{not json\n';
    writeFileSync(ctx.configPath, corrupt, 'utf8');
    assert.throws(() => saveAlertsConfig(ctx.configPath, { muted: true }), /config|JSON/i);
    assert.equal(readFileSync(ctx.configPath, 'utf8'), corrupt);
    assert.equal(readdirSync(ctx.root).some((name) => name.includes('.tmp-')), false);
  } finally {
    if (child && child.exitCode === null) child.kill();
    ctx.cleanup();
  }
});

// The lock retry must not swallow a broken lock file. A directory in place of
// the lock DB is SQLITE_CANTOPEN, not a lock race, so it has to surface as an
// error and leave the config untouched. The timeout guards the other direction:
// an unbounded retry would hang the suite instead of failing it.
test('D38 an unopenable lock file surfaces an error and leaves the config alone', { timeout: 5000 }, () => {
  const ctx = fixture();
  try {
    mkdirSync(`${ctx.configPath}.lock.sqlite`, { recursive: true });
    assert.throws(() => saveSourceEnabled(ctx.configPath, 'zcode', false), /unable to open|readonly|disk I\/O/i);
    assert.equal(readFileSync(ctx.configPath, 'utf8'), '{}\n');
  } finally {
    ctx.cleanup();
  }
});
