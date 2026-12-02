// The listening/closed transition for the realtime server. It is separated
// from the routes because it is the only part of the surface that can fail
// before a single request exists — and the only part that owns resources the
// process must give back.

/**
 * `listen` has to reject rather than hang: a port already bound, or a
 * synchronous throw from `listen` itself, both have to clear the paired
 * listener. Leaving the other one armed is what made a failed bind look like a
 * quiet hang instead of an error (D130).
 *
 * The three hooks are the resources in the order they matter:
 * - `onBound` may start timers, because the port is now ours.
 * - `destroyStreams` runs first on the way out: `server.close()` waits for
 *   every open connection, and an SSE stream never ends on its own (D68/D154).
 * - `onClosed` releases what was opened alongside the port, after it is gone.
 */
export function createLifecycle({
  server,
  port,
  onBound = null,
  destroyStreams = null,
  onClosed = null,
}) {
  let closing = null;

  return {
    listen() {
      return new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          if (onBound) onBound();
          resolve(server.address().port);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        try {
          server.listen(port, '127.0.0.1');
        } catch (error) {
          server.off('error', onError);
          server.off('listening', onListening);
          reject(error);
        }
      });
    },

    // Memoised: two shutdown paths (signal plus a failed start) both await
    // this, and a second `server.close()` would report ERR_SERVER_NOT_RUNNING
    // while `onClosed` ran a second time against an already-closed database.
    close() {
      if (closing) return closing;
      closing = new Promise((resolve) => {
        if (destroyStreams) destroyStreams();
        server.close(() => {
          if (onClosed) onClosed();
          resolve();
        });
      });
      return closing;
    },
  };
}
