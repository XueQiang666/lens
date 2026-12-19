import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defineAdapter } from '../src/adapters/base.mjs';
import { registerAdapter } from '../src/adapters/index.mjs';
import { createCollector } from '../src/realtime/collector.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { makeTempHome, stopCollector } from './helpers.mjs';

function makeGate() {
  let release;
  let signal;
  const gate = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { signal = resolve; });
  return { gate, release, entered, signal };
}

function slowAdapter(id, label, bytesRead) {
  const gate = makeGate();
  registerAdapter(defineAdapter({
    id,
    chunked: false,
    label,
    async discover() {
      return { available: true, files: [] };
    },
    async readIncremental() {
      gate.signal();
      await gate.gate;
      return { events: [], cursor: { done: true }, filesScanned: 1, bytesRead };
    },
    normalize(event) {
      return event;
    },
  }));
  return gate;
}

test('collector exposes transient per-source progress and clears it after the tick', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const first = slowAdapter('progress-slow-1', '慢来源一', 4096);
  const second = slowAdapter('progress-slow-2', '慢来源二', 1024);
  let collector;
  try {
    collector = createCollector({
      config: {
        timezone: 'UTC',
        sources: {
          'progress-slow-1': { enabled: true },
          'progress-slow-2': { enabled: true },
          fixture: { enabled: true },
        },
      },
      dbPath,
      ring: new RingBuffer(10),
      activeIntervalMs: 1000,
      idleIntervalMs: 5000,
    });
    assert.equal(collector.status.progress, null, 'an idle collector keeps no stale progress');

    collector.start();
    await first.entered;
    const atFirst = collector.status;
    assert.equal(atFirst.ticking, true);
    assert.equal(atFirst.progress.sourcesTotal, 3);
    assert.equal(atFirst.progress.sourcesDone, 0);
    assert.equal(atFirst.progress.currentSource, 'progress-slow-1');
    assert.deepEqual(atFirst.progress.completed, []);
    assert.equal(atFirst.progress.rowsNew, 0);
    assert.equal(atFirst.progress.bytesRead, 0);
    assert.ok(!Number.isNaN(Date.parse(atFirst.progress.startedAt)));

    first.release();
    await second.entered;
    const atSecond = collector.status;
    assert.equal(atSecond.progress.sourcesDone, 1);
    assert.equal(atSecond.progress.currentSource, 'progress-slow-2');
    assert.equal(atSecond.progress.bytesRead, 4096);
    assert.deepEqual(atSecond.progress.completed, [
      { id: 'progress-slow-1', rowsNew: 0, bytesRead: 4096, error: null },
    ]);

    second.release();
    for (let i = 0; i < 200 && (collector.status.ticks === 0 || collector.status.ticking); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const done = collector.status;
    assert.equal(done.ticking, false);
    assert.equal(done.ticks, 1);
    assert.equal(done.progress, null, 'progress is transient and gone once the tick settles');
    assert.equal(done.lastNew, 10, 'the fixture source still ran after the slow ones');
  } finally {
    first.release();
    second.release();
    await stopCollector(collector);
    cleanup();
  }
});
