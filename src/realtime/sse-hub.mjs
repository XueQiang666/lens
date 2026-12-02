// SSE transport for the realtime server: the client set, its write-buffer cap,
// the frame format and the keep-alive tick. None of it knows what a usage event
// is, which is why it lives apart from the handlers that decide what to send.

export const HEARTBEAT_MS = 15000;

export function sseFrame(item) {
  return `id: ${item.seq}\nevent: usage\ndata: ${JSON.stringify(item.event)}\n\n`;
}

// D68: an SSE client that stops reading would otherwise let the kernel-visible
// write buffer grow without bound, and a socket that dies mid-stream would
// throw EPIPE straight out of the broadcast loop. One cap and one error
// listener per client keeps both failures local to the client that caused them.
export const MAX_CLIENT_BUFFER_BYTES = 1024 * 1024;

export function createClientSet({ maxBufferBytes = MAX_CLIENT_BUFFER_BYTES } = {}) {
  const clients = new Set();
  function forget(res) {
    clients.delete(res);
    return false;
  }
  return {
    get size() {
      return clients.size;
    },
    has(res) {
      return clients.has(res);
    },
    delete(res) {
      return clients.delete(res);
    },
    add(res) {
      clients.add(res);
      res.on('error', () => forget(res));
      res.on('close', () => forget(res));
      return res;
    },
    // Returns the number of clients that actually received the frame.
    send(frame) {
      let sent = 0;
      for (const res of clients) {
        if (res.destroyed || res.writableEnded) {
          forget(res);
          continue;
        }
        if (res.writableLength > maxBufferBytes) {
          // The client is not draining. Drop it rather than buffer the whole
          // stream for a reader that may never come back; it reconnects with
          // Last-Event-ID and replays from the ring.
          forget(res);
          res.destroy();
          continue;
        }
        res.write(frame);
        sent += 1;
      }
      return sent;
    },
    endAll() {
      for (const res of clients) {
        try { res.end(); } catch { /* already gone */ }
        // A reader that stopped draining never finishes the graceful end, and
        // server.close() then waits forever. Destroy after end; the ring already
        // gives reconnecting clients Last-Event-ID replay (D154).
        try { res.destroy(); } catch { /* already gone */ }
      }
      clients.clear();
    },
  };
}

/**
 * The client set plus the keep-alive tick that has to start and stop with the
 * listener. Keeping them together is the point: a heartbeat started by listen()
 * and cleared by close() is a lifetime, and lifetimes belong with the thing they
 * belong to.
 *
 * The timer functions are injectable so the start/stop contract can be tested
 * without waiting fifteen seconds for the first ping.
 */
export function createSseHub({
  maxBufferBytes = MAX_CLIENT_BUFFER_BYTES,
  heartbeatMs = HEARTBEAT_MS,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
} = {}) {
  const clients = createClientSet({ maxBufferBytes });
  let heartbeat = null;
  return {
    get clientCount() {
      return clients.size;
    },
    has(res) {
      return clients.has(res);
    },
    add(res) {
      return clients.add(res);
    },
    send(frame) {
      return clients.send(frame);
    },
    startHeartbeat() {
      if (heartbeat) return;
      heartbeat = setIntervalImpl(() => {
        // The same guarded send drops sockets that died since the last frame
        // instead of writing a ping into a closed stream (D68).
        clients.send(': ping\n\n');
      }, heartbeatMs);
    },
    stop() {
      if (heartbeat) {
        clearIntervalImpl(heartbeat);
        heartbeat = null;
      }
      clients.endAll();
    },
  };
}
