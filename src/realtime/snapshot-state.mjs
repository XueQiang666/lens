// In-memory view behind /snapshot: today's per-source totals, the 5-minute
// active-session window and the last request. Collector commits update it
// incrementally, so polling /snapshot between writes stays in memory. Each
// read also reconciles the day's aggregate against SQLite with two indexed
// queries, so a write path that bypassed apply() — another process, a purge
// without a reset flag, a restored backup — reloads instead of leaving the
// float on stale numbers.

import { localDayKey } from '../time.mjs';
import { addCreditUnit, creditView } from '../report/credits.mjs';

export const ACTIVE_WINDOW_MS = 5 * 60 * 1000;
// D67: the window is pruned on write, not only on read. A serve that is polled
// for /api/report but never for /snapshot would otherwise keep every event of
// the process lifetime in memory.
export const WINDOW_PRUNE_EVERY = 64;

function zeroTotals() {
  return { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, credits: 0, credits_by_unit: Object.create(null) };
}

export function createSnapshotState({ db, timezone = 'Asia/Shanghai', now = Date.now }) {
  let day = null;
  let totals = new Map();
  let window = [];
  let last = null;
  let dataThrough = null;
  let schema = null;
  let pushesSincePrune = 0;

  function reload() {
    day = localDayKey(new Date(now()).toISOString(), timezone);
    totals = new Map();
    const rows = db
      .prepare(
        `SELECT source,
                COUNT(*) AS requests,
                COALESCE(SUM(input_tokens), 0) AS input_tokens,
                COALESCE(SUM(output_tokens), 0) AS output_tokens,
                COALESCE(SUM(total_tokens), 0) AS total_tokens,
                COALESCE(SUM(credits), 0) AS credits
         FROM usage_event WHERE ts_local_day = ? GROUP BY source`,
      )
      .all(day);
    for (const row of rows) {
      totals.set(row.source, {
        requests: row.requests,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        total_tokens: row.total_tokens,
        credits: row.credits,
        credits_by_unit: Object.create(null),
      });
    }
    const usageUnits = db
      .prepare(`SELECT source, COALESCE(credit_unit, '') AS credit_unit, COALESCE(SUM(credits), 0) AS credits
                FROM usage_event WHERE ts_local_day = ? GROUP BY source, credit_unit`)
      .all(day);
    const creditUnits = db
      .prepare(`SELECT source, COALESCE(credit_unit, '') AS credit_unit, COALESCE(SUM(credits), 0) AS credits
                FROM credit_event WHERE ts_local_day = ? GROUP BY source, credit_unit`)
      .all(day);
    for (const row of [...usageUnits, ...creditUnits]) {
      const acc = totals.get(row.source) ?? zeroTotals();
      addCreditUnit(acc, row.credits, row.credit_unit);
      totals.set(row.source, acc);
    }
    for (const [source, acc] of totals) totals.set(source, { ...acc, ...creditView(acc) });
    const since = new Date(now() - ACTIVE_WINDOW_MS).toISOString();
    window = db
      .prepare('SELECT source, session_id, project_key, total_tokens, ts_utc FROM usage_event WHERE ts_utc >= ?')
      .all(since);
    last = db.prepare('SELECT * FROM usage_event ORDER BY ts_utc DESC, id DESC LIMIT 1').get() ?? null;
    dataThrough = [
      db.prepare('SELECT MAX(ts_utc) AS ts FROM usage_event').get()?.ts,
      db.prepare('SELECT MAX(ts_utc) AS ts FROM credit_event').get()?.ts,
    ].filter(Boolean).sort().at(-1) ?? null;
    schema = db.prepare('SELECT MAX(version) AS version FROM schema_version').get()?.version ?? null;
    pushesSincePrune = 0;
  }

  // The read path's self-check: the day's aggregate is two indexed range scans,
  // so comparing it on every read costs well under a millisecond and catches
  // drift `PRAGMA data_version` cannot see (a skipped apply, an in-process
  // purge, a restored backup). Any mismatch reloads. Token counts and sums are
  // the whole visible payload, so a timestamp-only edit is out of scope here —
  // the next reload reads it back anyway.
  // Statements are prepared once, so polling /snapshot re-runs them in place
  // instead of re-parsing SQL on every read.
  let reconcileUsage = null;
  let reconcileCredit = null;
  function reconcile() {
    if (day === null) return;
    reconcileUsage ??= db.prepare(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(credits), 0) AS credits
       FROM usage_event WHERE ts_local_day = ?`,
    );
    reconcileCredit ??= db.prepare(
      `SELECT COALESCE(SUM(credits), 0) AS credits FROM credit_event WHERE ts_local_day = ?`,
    );
    const usage = reconcileUsage.get(day);
    const credit = reconcileCredit.get(day);
    let requests = 0;
    let input = 0;
    let output = 0;
    let total = 0;
    let credits = 0;
    for (const row of totals.values()) {
      requests += row.requests;
      input += row.input_tokens;
      output += row.output_tokens;
      total += row.total_tokens;
      // creditView collapses multi-unit days to credits=null, so the per-unit
      // values are the only stable sum to compare against SQL.
      for (const amount of Object.values(row.credits_by_unit ?? {})) credits += Number(amount) || 0;
    }
    const inSync = Number(usage.requests) === requests
      && Number(usage.input_tokens) === input
      && Number(usage.output_tokens) === output
      && Number(usage.total_tokens) === total
      && Math.abs(Number(usage.credits) + Number(credit.credits) - credits) <= 1e-6;
    if (!inSync) reload();
  }

  // D67: the same cut the read path applies, available to the write path. Both
  // call it, so a session that only polls /api/report cannot grow the window.
  function pruneWindow() {
    const since = new Date(now() - ACTIVE_WINDOW_MS).toISOString();
    if (window.some((row) => row.ts_utc < since)) {
      window = window.filter((row) => row.ts_utc >= since);
    }
  }

  function apply(row) {
    const rowDay = row.ts_local_day ?? localDayKey(row.ts_utc, timezone);
    // A late row for another day (or a local midnight crossing) invalidates the
    // incremental totals; one aggregate reload is cheaper than tracking slices.
    if (day === null || rowDay !== day) {
      reload();
      return;
    }
    const acc = totals.get(row.source) ?? zeroTotals();
    acc.requests += 1;
    acc.input_tokens += row.input_tokens ?? 0;
    acc.output_tokens += row.output_tokens ?? 0;
    acc.total_tokens += row.total_tokens ?? 0;
    acc.credits += row.credits ?? 0;
    addCreditUnit(acc, row.credits, row.credit_unit);
    Object.assign(acc, creditView(acc));
    totals.set(row.source, acc);
    if (row.session_id) {
      window.push({
        source: row.source,
        session_id: row.session_id,
        project_key: row.project_key ?? null,
        total_tokens: row.total_tokens ?? 0,
        ts_utc: row.ts_utc,
      });
      // Amortise the filter: a full scan per event would turn a cheap ingest
      // tick into O(window) work, but never pruning turns the window into the
      // process lifetime. Between prunes the window is at most
      // WINDOW_PRUNE_EVERY rows over the cut, which is bounded and small.
      pushesSincePrune += 1;
      if (pushesSincePrune >= WINDOW_PRUNE_EVERY) {
        pushesSincePrune = 0;
        pruneWindow();
      }
    }
    if (!last || row.ts_utc >= last.ts_utc) last = row;
    if (!dataThrough || row.ts_utc > dataThrough) dataThrough = row.ts_utc;
  }

  function snapshot(ring) {
    // The day label is fixed at reload time; with no new events after midnight
    // nothing else would notice the date change, so check it on every read.
    const today = localDayKey(new Date(now()).toISOString(), timezone);
    if (today !== day) reload();
    else reconcile();
    pruneWindow();
    pushesSincePrune = 0;
    const bySession = new Map();
    for (const row of window) {
      const key = `${row.source}:${row.session_id ?? ''}`;
      const acc = bySession.get(key);
      if (!acc) {
        bySession.set(key, {
          source: row.source,
          session_id: row.session_id ?? null,
          project_key: row.project_key ?? null,
          requests: 1,
          total_tokens: row.total_tokens,
          last_ts: row.ts_utc,
        });
      } else {
        acc.requests += 1;
        acc.total_tokens += row.total_tokens;
        if (row.ts_utc > acc.last_ts) acc.last_ts = row.ts_utc;
      }
    }
    const perSource = [...totals.entries()]
      .map(([source, acc]) => ({ source, ...acc }))
      .sort((a, b) => b.total_tokens - a.total_tokens);
    const total = perSource.reduce(
      (acc, row) => {
        for (const [unit, amount] of Object.entries(row.credits_by_unit ?? {})) addCreditUnit(acc, amount, unit);
        return {
          requests: acc.requests + row.requests,
          input_tokens: acc.input_tokens + row.input_tokens,
          output_tokens: acc.output_tokens + row.output_tokens,
          total_tokens: acc.total_tokens + row.total_tokens,
          credits: (acc.credits ?? 0) + (row.credits ?? 0),
          credits_by_unit: acc.credits_by_unit,
        };
      },
      zeroTotals(),
    );
    return {
      generatedAt: new Date(now()).toISOString(),
      dataThrough,
      schemaVersion: schema,
      today: { day, perSource, total: { ...total, ...creditView(total) } },
      activeSessions: [...bySession.values()].sort((a, b) => b.last_ts.localeCompare(a.last_ts)).slice(0, 20),
      lastRequest: last,
      recentEvents: ring ? ring.recent(50).map((item) => ({ seq: item.seq, ...item.event })) : [],
      lastSeq: ring ? ring.lastSeq : 0,
      ringTruncated: ring ? ring.truncated : false,
      firstSeq: ring ? ring.firstSeq : null,
    };
  }

  reload();
  return { reload, apply, snapshot, windowSize: () => window.length };
}