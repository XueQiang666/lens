// Realtime aggregations read from SQLite (the source of truth), so the live
// snapshot matches `report`/`query` for the same instant. Only the recent
// window is kept in memory; full history stays in the database.

import { localDayKey } from '../time.mjs';
import { addCreditUnit, creditView } from '../report/credits.mjs';

export function todayTotals(db, timezone = 'Asia/Shanghai', now = new Date()) {
  const today = localDayKey(now.toISOString(), timezone);
  const perSource = db
    .prepare(
      `SELECT source,
              COUNT(*) AS requests,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              COALESCE(SUM(credits), 0) AS credits
       FROM usage_event WHERE ts_local_day = ? GROUP BY source ORDER BY total_tokens DESC`,
    )
    .all(today);
  for (const row of perSource) row.credits_by_unit = Object.create(null);
  const usageUnits = db
    .prepare(`SELECT source, COALESCE(credit_unit, '') AS credit_unit, COALESCE(SUM(credits), 0) AS credits
              FROM usage_event WHERE ts_local_day = ? GROUP BY source, credit_unit`)
    .all(today);
  const creditUnits = db
    .prepare(`SELECT source, COALESCE(credit_unit, '') AS credit_unit, COALESCE(SUM(credits), 0) AS credits
              FROM credit_event WHERE ts_local_day = ? GROUP BY source, credit_unit`)
    .all(today);
  for (const row of [...usageUnits, ...creditUnits]) {
    let target = perSource.find((item) => item.source === row.source);
    if (!target) {
      target = { source: row.source, requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, credits: 0, credits_by_unit: Object.create(null) };
      perSource.push(target);
    }
    addCreditUnit(target, row.credits, row.credit_unit);
  }
  for (const row of perSource) Object.assign(row, creditView(row));
  perSource.sort((a, b) => b.total_tokens - a.total_tokens);
  const total = perSource.reduce(
    (acc, row) => {
      addCreditUnit(acc, 0, null);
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
    { requests: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0, credits: 0, credits_by_unit: Object.create(null) },
  );
  return { day: today, perSource, total: { ...total, ...creditView(total) } };
}

export function activeSessions(db, { windowMs = 5 * 60 * 1000, now = Date.now(), limit = 20 } = {}) {
  const since = new Date(now - windowMs).toISOString();
  return db
    .prepare(
      `SELECT source, session_id, project_key,
              COUNT(*) AS requests,
              COALESCE(SUM(total_tokens), 0) AS total_tokens,
              MAX(ts_utc) AS last_ts
       FROM usage_event WHERE ts_utc >= ?
       GROUP BY source, session_id ORDER BY last_ts DESC LIMIT ?`,
    )
    .all(since, limit);
}

export function lastRequest(db) {
  return db.prepare('SELECT * FROM usage_event ORDER BY ts_utc DESC, id DESC LIMIT 1').get() ?? null;
}

export function buildSnapshot(db, { timezone, ring }) {
  return {
    generatedAt: new Date().toISOString(),
    // The About page shows which snapshot the numbers come from; both reads are
    // index/pragma lookups, cheap enough for the 5s snapshot cadence.
    dataThrough: [
      db.prepare('SELECT MAX(ts_utc) AS ts FROM usage_event').get()?.ts,
      db.prepare('SELECT MAX(ts_utc) AS ts FROM credit_event').get()?.ts,
    ].filter(Boolean).sort().at(-1) ?? null,
    schemaVersion: db.prepare('SELECT MAX(version) AS version FROM schema_version').get()?.version ?? null,
    today: todayTotals(db, timezone),
    activeSessions: activeSessions(db),
    lastRequest: lastRequest(db),
    recentEvents: ring ? ring.recent(50).map((item) => ({ seq: item.seq, ...item.event })) : [],
    lastSeq: ring ? ring.lastSeq : 0,
    ringTruncated: ring ? ring.truncated : false,
    firstSeq: ring ? ring.firstSeq : null,
  };
}
