import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createLifecycle } from '../src/realtime/lifecycle.mjs';

// A stand-in for http.Server so the transitions can be driven step by step.
// The real one only reveals which listener fired by opening a port; here the
// question "was the other listener left armed?" is directly observable, and
// that is the failure D130 was about.
function fakeServer({ onListen = (server) => queueMicrotask(() => server.emit('listening')) } = {}) {
  const handlers = new Map();
  const calls = [];
  const server = {
    calls,
    armed: () => [...handlers.keys()].sort(),
    emit(event, arg) {
      const fn = handlers.get(event);
      if (!fn) return;
      // once() semantics: the listener is gone before it runs, which is why the
      // handler has to remove its counterpart explicitly.
      handlers.delete(event);
      fn(arg);
    },
    once(event, fn) {
      handlers.set(event, fn);
    },
    off(event, fn) {
      if (handlers.get(event) === fn) handlers.delete(event);
    },
    listen(port, host) {
      calls.push(`listen:${port}:${host}`);
      onListen(server);
    },
    close(callback) {
      calls.push('close');
      queueMicrotask(callback);
    },
    address: () => ({ port: 4321 }),
  };
  return server;
}

test('listen resolves with the port the OS chose and starts bound-only work first', async () => {
  const order = [];
  const server = fakeServer();
  const lifecycle = createLifecycle({
    server,
    port: 0,
    onBound: () => order.push('bound'),
    destroyStreams: () => order.push('destroy'),
    onClosed: () => order.push('closed'),
  });

  const port = await lifecycle.listen();

  assert.equal(port, 4321, 'port 0 means the kernel picks; the caller needs the real one');
  assert.deepEqual(order, ['bound'], 'timers may only start once the port is held');
  assert.deepEqual(server.armed(), [], 'both one-shot listeners must be gone after a successful bind');
  assert.deepEqual(server.calls, ['listen:0:127.0.0.1'], 'loopback only');
});

test('an EADDRINUSE event rejects and leaves no listener armed', async () => {
  const server = fakeServer({
    onListen: (target) => queueMicrotask(() => target.emit('error', Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' }))),
  });
  const lifecycle = createLifecycle({ server, port: 8787 });

  await assert.rejects(lifecycle.listen(), /EADDRINUSE/);
  assert.deepEqual(server.armed(), [], 'the listening listener would otherwise fire into a settled promise');
});

test('a synchronous throw from listen rejects instead of escaping the promise', async () => {
  const server = fakeServer({ onListen: () => { throw new Error('bad port'); } });
  const lifecycle = createLifecycle({ server, port: -1 });

  await assert.rejects(lifecycle.listen(), /bad port/);
  assert.deepEqual(server.armed(), []);
});

test('close destroys live streams before waiting on the server', async () => {
  const order = [];
  const server = fakeServer();
  // Log the close() call itself onto the same timeline: destroying the streams
  // inside the close callback would keep the two hooks in the right relative
  // order while leaving server.close() waiting on connections that never end.
  const realClose = server.close;
  server.close = (callback) => {
    order.push('close');
    return realClose(callback);
  };
  const lifecycle = createLifecycle({
    server,
    port: 0,
    destroyStreams: () => order.push('destroy'),
    onClosed: () => order.push('closed'),
  });

  await lifecycle.close();

  assert.deepEqual(order, ['destroy', 'close', 'closed']);
});

test('close is memoised so a second shutdown path cannot re-close the database', async () => {
  let destroys = 0;
  let closed = 0;
  const server = fakeServer();
  const lifecycle = createLifecycle({
    server,
    port: 0,
    destroyStreams: () => { destroys += 1; },
    onClosed: () => { closed += 1; },
  });

  const first = lifecycle.close();
  const second = lifecycle.close();
  assert.equal(second, first, 'both callers must await the same transition');
  await first;

  assert.equal(destroys, 1);
  assert.equal(closed, 1, 'the owned database is closed exactly once');
  assert.deepEqual(server.calls, ['close']);
});
