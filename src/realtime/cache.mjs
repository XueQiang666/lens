// Versioned query cache for the realtime HTTP surface. A cached result is only
// reused while the data version it was computed from is still current, so a
// 1s refresh costs zero SQL between writes. The version is bumped by every
// in-process write (collector commits) and by PRAGMA data_version when another
// connection commits (CLI ingest, price sets).

export function canonicalQueryKey(pathname, params) {
  const pairs = [...params.entries()].sort(
    ([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : av > bv ? 1 : 0) : a < b ? -1 : 1),
  );
  return `${pathname}?${pairs.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')}`;
}

export function createResultCache({ max = 64 } = {}) {
  const store = new Map();
  let hits = 0;
  let misses = 0;
  return {
    get(key, version) {
      const entry = store.get(key);
      if (entry && entry.version === version) {
        store.delete(key);
        store.set(key, entry);
        hits += 1;
        return { hit: true, value: entry.value };
      }
      misses += 1;
      if (entry) store.delete(key);
      return { hit: false };
    },
    set(key, version, value) {
      store.set(key, { version, value });
      if (store.size > max) store.delete(store.keys().next().value);
    },
    clear() {
      store.clear();
    },
    get size() {
      return store.size;
    },
    get stats() {
      return { hits, misses, size: store.size };
    },
  };
}

export function createDataVersion({ db }) {
  let version = 1;
  // data_version only moves when ANOTHER connection commits: our own writes
  // are invisible here and bump the counter directly through collector commits.
  let pragma = null;
  function read() {
    try {
      pragma ??= db.prepare('PRAGMA data_version');
      return Number(pragma.get()?.data_version ?? 0);
    } catch {
      return null;
    }
  }
  let observed = read();
  return {
    get version() {
      return version;
    },
    bump() {
      version += 1;
      return version;
    },
    probe() {
      const next = read();
      const changed = next !== null && observed !== null && next !== observed;
      if (changed) version += 1;
      if (next !== null) observed = next;
      return { version, changed };
    },
  };
}