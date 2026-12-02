import assert from 'node:assert/strict';
import { test } from 'node:test';

import { HEARTBEAT_MS, MAX_CLIENT_BUFFER_BYTES, createSseHub, sseFrame } from '../src/realtime/sse-hub.mjs';

// Just the surface the hub touches, so the buffer and timer rules can be driven
// without sockets.
function fakeRes({ writableLength = 0 } = {}) {
  const listeners = new Map();
  const written = [];
  const res = {
    writableLength,
    destroyed: false,
    writableEnded: false,
    written,
    ended: false,
    on(event, handler) {
      listeners.set(event, [...(listeners.get(event) ?? []), handler]);
      return res;
    },
    emit(event) {
      for (const handler of listeners.get(event) ?? []) handler();
    },
    write(chunk) {
      written.push(chunk);
      return true;
    },
    end() {
      res.ended = true;
    },
    destroy() {
      res.destroyed = true;
    },
  };
  return res;
}

function fakeTimers() {
  const started = [];
  const cleared = [];
  return {
    started,
    cleared,
    setIntervalImpl(fn, ms) {
      const handle = { fn, ms };
      started.push(handle);
      return handle;
    },
    clearIntervalImpl(handle) {
      cleared.push(handle);
    },
  };
}

test('sseFrame keeps the wire format clients replay against', () => {
  assert.equal(
    sseFrame({ seq: 7, event: { source: 'zcode' } }),
    'id: 7\nevent: usage\ndata: {"source":"zcode"}\n\n',
    'the id/event/data shape and the trailing blank line are part of the protocol',
  );
});

test('the hub starts one heartbeat, pings through the guarded send, and stops it', () => {
  const timers = fakeTimers();
  const hub = createSseHub(timers);
  const res = fakeRes();
  hub.add(res);

  hub.startHeartbeat();
  hub.startHeartbeat();
  assert.equal(timers.started.length, 1, 'listen() must not stack a second interval');
  assert.equal(timers.started[0].ms, HEARTBEAT_MS);
  assert.equal(HEARTBEAT_MS, 15000, 'the ping period is part of the protocol, not a tuning knob');

  timers.started[0].fn();
  assert.deepEqual(res.written, [': ping\n\n']);

  hub.stop();
  assert.equal(timers.cleared.length, 1);
  assert.equal(res.ended, true);
  assert.equal(res.destroyed, true, 'a stalled reader must be destroyed or close() waits forever');

  hub.stop();
  assert.equal(timers.cleared.length, 1, 'a second close is a no-op, not a second clearInterval');
});

test('the hub drops a client that stopped draining instead of buffering for it', () => {
  const timers = fakeTimers();
  const hub = createSseHub({ ...timers, maxBufferBytes: 64 });
  const healthy = fakeRes();
  const stalled = fakeRes({ writableLength: 65 });
  hub.add(healthy);
  hub.add(stalled);

  assert.equal(hub.send('frame'), 1, 'only the draining client counts as reached');
  assert.deepEqual(healthy.written, ['frame']);
  assert.equal(stalled.destroyed, true);
  assert.equal(hub.clientCount, 1);
  assert.equal(MAX_CLIENT_BUFFER_BYTES, 1024 * 1024, 'the production cap stays at 1 MiB');
});
