import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { DEFAULT_RING_CAPACITY, MAX_RING_CAPACITY, RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { MAX_POLL_INTERVAL_MS, MIN_POLL_INTERVAL_MS, createCollector } from '../src/realtime/collector.mjs';
import { readServeAuth } from '../src/realtime/auth-token.mjs';
import { makeTempHome, runCli, stopCollector } from './helpers.mjs';

// D52: a NaN capacity used to make `items.length > NaN` always false, so the
// ring never evicted and grew until the process died.
test('D52 RingBuffer falls back to a real capacity instead of never evicting', () => {
  for (const bad of [Number.NaN, 0, -1, 'abc', null, undefined, Number.POSITIVE_INFINITY]) {
    const ring = new RingBuffer(bad);
    assert.equal(ring.capacity, DEFAULT_RING_CAPACITY, `capacity ${String(bad)} must fall back`);
    for (let i = 0; i < DEFAULT_RING_CAPACITY + 50; i += 1) ring.push({ i });
    assert.equal(ring.size, DEFAULT_RING_CAPACITY, `capacity ${String(bad)} must still evict`);
  }
  const clamped = new RingBuffer(MAX_RING_CAPACITY * 10);
  assert.equal(clamped.capacity, MAX_RING_CAPACITY);
  assert.equal(new RingBuffer(3).capacity, 3, 'a legal capacity is untouched');
});

// D52: the constructor used to hand NaN straight to setTimeout, which Node
// downgrades to 1 ms and reports as TimeoutNaNWarning.
test('D52 the collector never arms a NaN timer', async () => {
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning);
  process.on('warning', onWarning);
  const { dbPath, cleanup } = makeTempHome();
  let collector;
  try {
    collector = createCollector({
      config: { timezone: 'Asia/Shanghai', sources: {} },
      dbPath,
      ring: new RingBuffer(5),
      activeIntervalMs: Number.NaN,
      idleIntervalMs: Number.NaN,
    });
    assert.equal(collector.status.activeIntervalMs, 1000);
    assert.equal(collector.status.idleIntervalMs, 5000);
    collector.start();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(warnings.filter((w) => w.name === 'TimeoutNaNWarning').length, 0, 'no TimeoutNaNWarning');
  } finally {
    await stopCollector(collector);
    process.off('warning', onWarning);
    cleanup();
  }
});

// D52 acceptance 4: the constructor path and setIntervals share one floor.
test('D52 setIntervals and the constructor share the poll floor', async () => {
  const { dbPath, cleanup } = makeTempHome();
  let collector;
  try {
    collector = createCollector({
      config: { timezone: 'Asia/Shanghai', sources: {} },
      dbPath,
      ring: new RingBuffer(5),
      activeIntervalMs: 1000,
      idleIntervalMs: 5000,
    });
    assert.equal(MIN_POLL_INTERVAL_MS, 100);
    const rejected = collector.setIntervals({ activeIntervalMs: 50, idleIntervalMs: 0 });
    assert.equal(rejected.activeIntervalMs, 1000, 'below-floor values are ignored, not applied');
    assert.equal(rejected.idleIntervalMs, 5000);
    const clamped = collector.setIntervals({ idleIntervalMs: MAX_POLL_INTERVAL_MS * 2 });
    assert.equal(clamped.idleIntervalMs, MAX_POLL_INTERVAL_MS, 'above-ceiling values clamp to the shared ceiling');
    await stopCollector(collector);
    collector = null;
  } finally {
    await stopCollector(collector);
    cleanup();
  }
});

// D52 acceptance 1-3 end to end: `serve --interval abc --buffer abc` must not
// enter a 1 ms poll loop, and the operator must be told what was substituted.
test('D52 serve rejects unparseable interval and buffer flags without a NaN timer', async () => {
  const { dir, dbPath, cleanup } = makeTempHome();
  const configPath = join(dir, 'lens.config.json');
  writeFileSync(configPath, JSON.stringify({ dataDir: dir, timezone: 'Asia/Shanghai', sources: {} }), 'utf8');
  const child = spawn(process.execPath, [
    new URL('../src/cli.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    'serve', '--port', '0', '--interval', 'abc', '--idle-interval', 'abc', '--buffer', 'abc', '--json',
  ], {
    env: { ...process.env, LENS_HOME: dir, LENS_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    let port = null;
    for (let i = 0; i < 120 && port === null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const match = stdout.match(/"port":\s*(\d+)/);
      if (match) port = Number(match[1]);
    }
    assert.ok(port, `serve did not start (stderr: ${stderr})`);
    const token = readServeAuth(dir, { port })?.token;
    assert.ok(token, 'serve publishes its boot token to the local credential file');
    assert.match(stderr, /--interval expects a number, got "abc"; using 1000/);
    assert.match(stderr, /--idle-interval expects a number, got "abc"; using 5000/);
    assert.match(stderr, /--buffer expects a number, got "abc"; using 500/);
    assert.doesNotMatch(stderr, /TimeoutNaNWarning/);
    // SEC-02: /health no longer answers in detail without the token, so read the
    // collector status where it actually lives.
    const collectors = await fetch(`http://127.0.0.1:${port}/api/collectors`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then((r) => r.json());
    assert.equal(collectors.summary.collector.activeIntervalMs, 1000, 'the collector must not poll every millisecond');
  } finally {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
    cleanup();
  }
});

// A port is an address, not a preference: clamping 99999 to 65535 would bind a
// port the operator never asked for, so the strict path fails the command.
test('D52 serve rejects an out-of-range port instead of binding something unexpected', () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const configPath = join(dir, 'lens.config.json');
    writeFileSync(configPath, JSON.stringify({ dataDir: dir, timezone: 'Asia/Shanghai', sources: {} }), 'utf8');
    const result = runCli(['serve', '--port', '99999', '--config', configPath, '--db', join(dir, 'lens.db'), '--json'], { env: { LENS_HOME: dir } });
    assert.notEqual(result.status, 0, 'an out-of-range port must fail rather than bind something unexpected');
    assert.match(result.stderr, /--port 99999 is outside 0\.\.65535/);
    assert.doesNotMatch(result.stdout, /"port"/, 'nothing may be reported as listening');
  } finally {
    cleanup();
  }
});

// The non-strict path still clamps where a value is a preference, not an address.
// serve stays resident, so wait for the note instead of guessing a kill deadline:
// under a loaded suite the child can take longer than any fixed timeout to boot.
test('D52 serve clamps an out-of-range interval to the shared boundaries', async () => {
  const { dir, cleanup } = makeTempHome();
  const configPath = join(dir, 'lens.config.json');
  writeFileSync(configPath, JSON.stringify({ dataDir: dir, timezone: 'Asia/Shanghai', sources: {} }), 'utf8');
  const child = spawn(process.execPath, [
    new URL('../src/cli.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    'serve', '--port', '0', '--interval', '99999999', '--config', configPath,
    '--db', join(dir, 'lens.db'), '--json',
  ], {
    env: { ...process.env, LENS_HOME: dir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  try {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !/--interval 99999999 is outside/.test(stderr) && child.exitCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.match(stderr, /--interval 99999999 is outside 100\.\.3600000; using 3600000/);
  } finally {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
    cleanup();
  }
});
