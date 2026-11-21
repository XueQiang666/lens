// In-memory ring of the most recent normalized events. Each push gets a
// monotonic seq used as the SSE event id, so reconnecting clients can resume
// from Last-Event-ID. Full history always lives in SQLite, not here.

export class RingBuffer {
  constructor(capacity = 500) {
    this.capacity = capacity;
    this.items = [];
    this.seq = 0;
  }

  push(event) {
    this.seq += 1;
    const item = { seq: this.seq, event };
    this.items.push(item);
    if (this.items.length > this.capacity) this.items.shift();
    return this.seq;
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

  recent(limit = 50) {
    return this.items.slice(-limit);
  }

  get lastSeq() {
    return this.seq;
  }

  get size() {
    return this.items.length;
  }
}
