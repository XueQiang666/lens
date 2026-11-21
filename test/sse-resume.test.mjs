import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { parseSseFrame } from '../desktop/ipc-bridge.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';

// D16: a stub SSE server backed by the REAL serve ring semantics
// (src/realtime/ring-buffer.mjs + server.mjs handleEvents): on connect it
// replays ring.since(Last-Event-ID), capped like the server's replayLimit.
// The client mirrors desktop/main.mjs dispatchFrame + startAlertStream: track
// the max usage seq and send it as Last-Event-ID on reconnect.
function startStubServer({ capacity = 500, replayLimit = 50 } = {}) {
  const ring = new RingBuffer(capacity);
  const connections = [];
  let live = null;
  const server = http.createServer((req, res) => {
    connections.push({ lastId: req.headers['last-event-id'] ?? null });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    const lastId = req.headers['last-event-id'];
    if (lastId !== undefined) {
      for (const item of ring.since(lastId).slice(-replayLimit)) {
        res.write(`id: ${item.seq}\nevent: usage\ndata: ${JSON.stringify(item.event)}\n\n`);
      }
    }
    res.write(': ping\n\n');
    live = res;
    req.on('close', () => { if (live === res) live = null; res.end(); });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      port: server.address().port,
      connections,
      emit(event) {
        const seq = ring.push(event);
        if (live) live.write(`id: ${seq}\nevent: usage\ndata: ${JSON.stringify(event)}\n\n`);
        return seq;
      },
      // SSE connections are long-lived: close() alone never fires while one is
      // open, so drop every socket first (mirrors server.close in server.mjs).
      close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
    }));
  });
}

// Minimal SSE client mirroring desktop/main.mjs: resume rule + dispatch.
function connectClient(port, state, onFrame) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: 'text/event-stream' };
    if (state.lastSeq > 0) headers['Last-Event-ID'] = String(state.lastSeq);
    const req = http.get({ host: '127.0.0.1', port, path: '/events', headers }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const parsed = parseSseFrame(frame);
          if (parsed) {
            if (parsed.event === 'usage' && parsed.id) {
              const n = Number(parsed.id);
              if (Number.isFinite(n)) state.lastSeq = Math.max(state.lastSeq, n);
            }
            onFrame(parsed);
          }
        }
      });
      resolve({ req, res });
    });
    req.on('error', reject);
  });
}

const usageIds = (seen) => seen.filter((f) => f.event === 'usage').map((f) => JSON.parse(f.data).event_id);

test('D16 reconnect resumes via Last-Event-ID and replays missed frames exactly once', async () => {
  const stub = await startStubServer();
  try {
    const state = { lastSeq: 0 };
    const seen = [];
    const onFrame = (parsed) => seen.push(parsed);

    const first = await connectClient(stub.port, state, onFrame);
    stub.emit({ event_id: 'e1' });
    stub.emit({ event_id: 'e2' });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(seen.length, 2);
    assert.equal(state.lastSeq, 2);

    // Drop the connection; emit two more events while disconnected.
    first.res.destroy();
    first.req.destroy();
    await new Promise((r) => setTimeout(r, 50));
    stub.emit({ event_id: 'e3' });
    stub.emit({ event_id: 'e4' });

    // Reconnect with the resume rule: the stub must see Last-Event-ID: 2.
    const second = await connectClient(stub.port, state, onFrame);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(stub.connections.length, 2);
    assert.equal(stub.connections[1].lastId, '2', 'reconnect carries the last seen seq');
    // e3/e4 replayed exactly once; e1/e2 not repeated.
    assert.deepEqual(usageIds(seen), ['e1', 'e2', 'e3', 'e4'], 'missed frames replayed exactly once, no duplicates');
    assert.equal(state.lastSeq, 4);
    second.res.destroy();
    second.req.destroy();
  } finally {
    await stub.close();
  }
});

test('D16 a serve restart (seq reset) still delivers the new boot frames', async () => {
  const stub = await startStubServer();
  const state = { lastSeq: 0 };
  const seen = [];
  const first = await connectClient(stub.port, state, (p) => seen.push(p));
  stub.emit({ event_id: 'e1' });
  stub.emit({ event_id: 'e2' });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(state.lastSeq, 2);
  first.res.destroy();
  first.req.destroy();
  await stub.close();

  // Simulate a serve restart: a fresh ring whose seq starts at 1 again. The
  // client reconnects with the stale Last-Event-ID: 2; ring.since must treat
  // an id ahead of this boot as pre-restart and replay the new boot (the fix
  // lives in RingBuffer.since, which this stub uses verbatim).
  const restarted = await startStubServer();
  try {
    restarted.emit({ event_id: 'n1' }); // seq 1 on the new boot
    const second = await connectClient(restarted.port, state, (p) => seen.push(p));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(restarted.connections[0].lastId, '2', 'the stale id is still sent');
    assert.ok(usageIds(seen).includes('n1'), 'the new boot frame is received after a seq reset');
    assert.equal(state.lastSeq, 2, 'resume point stays monotonic until the new boot overtakes it');
    // Once the new boot passes the old id, normal resume applies again.
    restarted.emit({ event_id: 'n2' });
    restarted.emit({ event_id: 'n3' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(state.lastSeq, 3);
    second.res.destroy();
    second.req.destroy();
    await new Promise((r) => setTimeout(r, 30));
    restarted.emit({ event_id: 'n4' });
    const third = await connectClient(restarted.port, state, (p) => seen.push(p));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(restarted.connections[1].lastId, '3');
    assert.deepEqual(usageIds(seen).slice(-1), ['n4'], 'post-overtake reconnect replays only the missed frame');
    third.res.destroy();
    third.req.destroy();
  } finally {
    await restarted.close();
  }
});