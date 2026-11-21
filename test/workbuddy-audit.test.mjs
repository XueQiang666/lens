import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { workbuddyAdapter } from '../src/adapters/workbuddy.mjs';
import { makeTempHome } from './helpers.mjs';

const REL = '2026-11-21/perf__wb.log';

function quaLine(marker, payload, pid = 1) {
  const stamp = '2026/11/21 10:00:00.000';
  return `[${stamp}] [Info] [pid=${pid}] [ModelProvider]  [SseMonitor#x] ${marker} ${JSON.stringify(payload)}`;
}

function triple(id, pid = 1) {
  const ids = { conversation_id: 'c1', conversation_request_id: `r-${id}`, message_id: id };
  const end = { ...ids, model: 'm', prompt_tokens: '10', completion_tokens: '2', total_tokens: '12', ttft_ms: '5', total_cost_ms: '20', finish_flag: 'done' };
  return [quaLine('qua.enqueue:', ids, pid), quaLine('qua.start:', ids, pid), quaLine('qua.end:', end, pid)].join('\n') + '\n';
}

// D13: the audit must stay correct when the cursor round-trips through JSON
// (Set -> array -> Set) and when a v1 array-based cursor is upgraded in place.
test('D13 audit dedup survives JSON round-trip and v1 cursor upgrade', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const logsDir = join(dir, 'logs');
    const file = join(logsDir, REL);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, triple('m1') + triple('m2'), 'utf8');
    const config = { enabled: true, logsDir, timezone: 'Asia/Shanghai' };

    const first = await workbuddyAdapter.readIncremental({}, config, await workbuddyAdapter.discover(config));
    assert.equal(first.events.length, 2);
    assert.equal(first.coverage.totals.enqueueUniqueIds, 2);
    assert.equal(first.coverage.totals.startUniqueIds, 2);
    assert.equal(first.coverage.totals.endUniqueIds, 2);
    assert.equal(first.cursor.auditVersion, 2);

    // Duplicate lines appended: the adapter re-emits the end event (dedup is
    // the store's INSERT OR IGNORE job), but the AUDIT must stay deduped.
    appendFileSync(file, triple('m1'), 'utf8');
    const second = await workbuddyAdapter.readIncremental(JSON.parse(JSON.stringify(first.cursor)), config, await workbuddyAdapter.discover(config));
    assert.equal(second.coverage.totals.enqueueUniqueIds, 2, 'audit stays deduped after JSON round-trip');
    assert.equal(second.coverage.totals.startUniqueIds, 2);
    assert.equal(second.coverage.totals.endUniqueIds, 2);

    // A v1 cursor (arrays, auditVersion 1) upgrades without a rescan and keeps counts.
    const v1 = JSON.parse(JSON.stringify(second.cursor));
    v1.auditVersion = 1;
    for (const state of Object.values(v1.files)) {
      if (state.audit) {
        state.audit.enqueueIds = [...new Set(state.audit.enqueueIds)];
        state.audit.startIds = [...new Set(state.audit.startIds)];
        state.audit.endIds = [...new Set(state.audit.endIds)];
        state.audit.startInfo = Object.fromEntries(Object.entries(state.audit.startInfo ?? {}));
      }
    }
    appendFileSync(file, triple('m3'), 'utf8');
    const third = await workbuddyAdapter.readIncremental(v1, config, await workbuddyAdapter.discover(config));
    assert.equal(third.events.length, 1, 'v1 cursor continues incrementally, no forced rescan');
    assert.equal(third.cursor.auditVersion, 2);
    assert.equal(third.coverage.totals.enqueueUniqueIds, 3);
    assert.equal(third.coverage.totals.endUniqueIds, 3);
  } finally {
    cleanup();
  }
});

// D13: O(1) dedup at scale — 30k requests must not degrade into quadratic scans.
// Correctness is the assertion; the timing bound is a generous smoke guard.
test('D13 30k-request audit stays correct and fast (no quadratic includes)', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const logsDir = join(dir, 'logs');
    const file = join(logsDir, REL);
    mkdirSync(dirname(file), { recursive: true });
    const N = 30000;
    let text = '';
    for (let i = 0; i < N; i += 1) text += triple(`m${i}`);
    writeFileSync(file, text, 'utf8');
    const config = { enabled: true, logsDir, timezone: 'Asia/Shanghai' };

    const started = Date.now();
    const first = await workbuddyAdapter.readIncremental({}, config, await workbuddyAdapter.discover(config));
    const elapsed = Date.now() - started;
    assert.equal(first.events.length, N);
    assert.equal(first.coverage.totals.enqueueUniqueIds, N);
    assert.equal(first.coverage.totals.startUniqueIds, N);
    assert.equal(first.coverage.totals.endUniqueIds, N);
    assert.equal(first.coverage.totals.missingEndIds.length, 0);
    // Quadratic includes on 30k ids took minutes in the audit; Set dedup must
    // finish in seconds. 30s is a generous ceiling for slow CI disks.
    assert.ok(elapsed < 30000, `30k requests took ${elapsed}ms, expected well under 30s`);

    // An idle second pass over the same 30k cursor must also stay fast.
    const t2 = Date.now();
    const second = await workbuddyAdapter.readIncremental(JSON.parse(JSON.stringify(first.cursor)), config, await workbuddyAdapter.discover(config));
    const elapsed2 = Date.now() - t2;
    assert.equal(second.events.length, 0);
    assert.ok(elapsed2 < 10000, `idle pass took ${elapsed2}ms`);
  } finally {
    cleanup();
  }
});