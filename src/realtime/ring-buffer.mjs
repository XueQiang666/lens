// In-memory ring of the most recent normalized events. Each push gets a
// monotonic seq used as the SSE event id, so reconnecting clients can resume
// from Last-Event-ID. Full history always lives in SQLite, not here.

// D52: the capacity comes from a CLI/config value, so it must never be able to
// disable eviction. `length > NaN` is always false — a NaN capacity silently
// turns the ring into an unbounded array that grows until the process dies.
export const DEFAULT_RING_CAPACITY = 500;
export const MAX_RING_CAPACITY = 100_000;

function normalizeCapacity(capacity) {
  if (capacity === undefined || capacity === null) return DEFAULT_RING_CAPACITY;
  const value = Number(capacity);
  if (!Number.isFinite(value) || value < 1) return DEFAULT_RING_CAPACITY;
  return Math.min(Math.trunc(value), MAX_RING_CAPACITY);
}

export class RingBuffer {
  constructor(capacity = DEFAULT_RING_CAPACITY, { startSeq = 0 } = {}) {
    this.capacity = normalizeCapacity(capacity);
    this.items = [];
    const initial = Number(startSeq);
    this.seq = Number.isSafeInteger(initial) && initial > 0 ? initial : 0;
    this.truncated = false;
  }

  push(event) {
    this.seq += 1;
    const item = { seq: this.seq, event };
    this.items.push(item);
    if (this.items.length > this.capacity) {
      this.items.shift();
      this.truncated = true;
    }
    return this.seq;
  }

  hasGapSince(lastSeq) {
    const from = Number(lastSeq);
    return Number.isFinite(from) && this.items.length > 0 && from < this.items[0].seq - 1;
  }

  since(lastSeq) {
    const from = Number(lastSeq);
    if (!Number.isFinite(from)) return this.items.slice();
    // D16: an id ahead of this boot's counter cannot belong to this boot — the
    // client resumed with a pre-restart id after a serve restart reset seq to
    // 0. Replay everything held instead of starving the reconnect forever.
    if (from > this.seq) return this.items.slice();
    return this.items.filter((item) => item.seq > from);
  }

  /**
   * The frames a reconnecting client should receive, plus an explicit gap when
   * this ring cannot bring it up to date by itself (DATA-02). Two things can
   * lose frames: the ring already evicted entries past the client's id, or the
   * replay cap drops the oldest pending ones. Either way the caller must say so
   * instead of silently replaying a suffix the client will mistake for the
   * whole delta.
   */
  replay(lastSeq, limit = Infinity) {
    const pending = this.since(lastSeq);
    const capped = Number.isFinite(limit) && limit >= 0 ? pending.slice(-limit) : pending;
    const from = Number(lastSeq);
    const evicted = this.hasGapSince(lastSeq);
    const dropped = pending.length - capped.length;
    const gap = evicted || dropped > 0
      ? {
          requested: Number.isFinite(from) ? from : null,
          firstSeq: capped[0]?.seq ?? null,
          lastSeq: this.seq,
          dropped,
          evicted,
        }
      : null;
    return { items: capped, gap };
  }

  recent(limit = 50) {
    return this.items.slice(-limit);
  }

  get lastSeq() {
    return this.seq;
  }

  get firstSeq() {
    return this.items[0]?.seq ?? null;
  }

  get size() {
    return this.items.length;
  }
}
