import { localDayKey, wallTimeToUtc } from '../time.mjs';

// The window is a plain IN-list of day keys, so the count must stay a positive
// integer within SQLite's variable limit (server clamps to the same range).
export const RECAP_MAX_DAYS = 3650;

export function assertRecapDays(days) {
  if (!Number.isInteger(days) || days < 1 || days > RECAP_MAX_DAYS) {
    throw new Error(`invalid days: ${days} (expected an integer 1..${RECAP_MAX_DAYS})`);
  }
  return days;
}

export function recapDayKeys(days, timezone = 'Asia/Shanghai', now = new Date()) {
  assertRecapDays(days);
  const today = localDayKey(now.toISOString(), timezone);
  const [year, month, day] = today.split('-').map(Number);
  const base = Date.UTC(year, month - 1, day);
  const keys = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    keys.push(new Date(base - i * 86400000).toISOString().slice(0, 10));
  }
  return keys;
}

function boundsOf(dayKeys, timezone) {
  const [y1, m1, d1] = dayKeys[0].split('-').map(Number);
  const [y2, m2, d2] = dayKeys[dayKeys.length - 1].split('-').map(Number);
  const next = new Date(Date.UTC(y2, m2 - 1, d2) + 86400000);
  return {
    sinceIso: wallTimeToUtc({ year: y1, month: m1, day: d1, hour: 0 }, timezone),
    untilIso: wallTimeToUtc({ year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate(), hour: 0 }, timezone),
  };
}

function safeParse(text) {
  if (!text) return {};
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}

// Reads the window back out of recap_*. Sessions carry counts only (no
// bodies); `human` is a placeholder array so aggregate/summarize can run
// unchanged against on-the-fly extraction.
export function queryRecap(db, { days, timezone = 'Asia/Shanghai', now = new Date() }) {
  assertRecapDays(days);
  const dayKeys = recapDayKeys(days, timezone, now);
  const { sinceIso, untilIso } = boundsOf(dayKeys, timezone);
  const placeholders = dayKeys.map(() => '?').join(',');
  const ambiguousIds = new Set(db.prepare('SELECT session_id, meta_json FROM recap_session WHERE source = ?').all('qoder')
    .filter((row) => safeParse(row.meta_json).legacyAmbiguous).map((row) => row.session_id));
  const dayRows = db.prepare(`SELECT * FROM recap_day WHERE day_key IN (${placeholders})`).all(...dayKeys)
    .filter((row) => !ambiguousIds.has(row.session_id));

  const sessionIds = [...new Set(dayRows.map((row) => row.session_id))];
  const metaById = new Map();
  if (sessionIds.length) {
    const metaPlaceholders = sessionIds.map(() => '?').join(',');
    for (const row of db.prepare(`SELECT * FROM recap_session WHERE session_id IN (${metaPlaceholders})`).all(...sessionIds)) {
      metaById.set(row.session_id, row);
    }
  }

  const sessions = new Map();
  const ensure = (id) => {
    const cached = sessions.get(id);
    if (cached) return cached;
    const meta = metaById.get(id);
    const metaData = safeParse(meta?.meta_json);
    const session = {
      sessionId: id,
      displaySessionId: metaData.sessionId ?? id,
      recapSessionId: id,
      usageSessionId: metaData.sessionId ?? null,
      projectSlug: null,
      project: meta?.project_key ?? '未归属',
      subagent: Boolean(meta?.subagent),
      model: meta?.model ?? null,
      human: [],
      tools: 0,
      toolNames: {},
      edits: {},
      firstTs: meta?.first_ts ? Date.parse(meta.first_ts) : Infinity,
      lastTs: meta?.last_ts ? Date.parse(meta.last_ts) : -Infinity,
    };
    sessions.set(id, session);
    return session;
  };

  const activeDays = new Set();
  for (const row of dayRows) {
    const session = ensure(row.session_id);
    if (session.project === '未归属' && row.project_key) session.project = row.project_key;
    activeDays.add(row.day_key);
    session.tools += row.tools ?? 0;
    const anchor = row.first_ts ? Date.parse(row.first_ts) : Date.parse(sinceIso);
    for (let index = 0; index < (row.messages ?? 0); index += 1) {
      session.human.push({ ts: anchor, text: '', clean: false });
    }
    for (const [key, value] of Object.entries(safeParse(row.tool_json))) {
      session.toolNames[key] = (session.toolNames[key] ?? 0) + value;
    }
    for (const [key, value] of Object.entries(safeParse(row.files_json))) {
      session.edits[key] = (session.edits[key] ?? 0) + value;
    }
    if (row.first_ts && Date.parse(row.first_ts) < session.firstTs) session.firstTs = Date.parse(row.first_ts);
    if (row.last_ts && Date.parse(row.last_ts) > session.lastTs) session.lastTs = Date.parse(row.last_ts);
  }

  const todos = db.prepare(
    `SELECT ts_utc, project_key, session_id, quote FROM recap_todo
      WHERE ts_utc >= ? AND ts_utc < ? ORDER BY ts_utc`,
  ).all(sinceIso, untilIso).filter((row) => !ambiguousIds.has(row.session_id)).map((row) => ({
    ts: Date.parse(row.ts_utc),
    project: row.project_key,
    sessionId: row.session_id,
    displaySessionId: safeParse(metaById.get(row.session_id)?.meta_json).sessionId ?? row.session_id,
    quote: row.quote,
  }));

  const skills = db.prepare(
    'SELECT skill, usage_count, last_used_at FROM recap_skill ORDER BY usage_count DESC, skill LIMIT 12',
  ).all().map((row) => ({
    skill: row.skill,
    usageCount: row.usage_count,
    lastUsedAt: row.last_used_at ? Date.parse(row.last_used_at) : null,
  }));

  return {
    sessions: [...sessions.values()].sort((a, b) => b.lastTs - a.lastTs),
    todos,
    skills,
    dayKeys,
    activeDays: activeDays.size,
    sinceIso,
    untilIso,
    sinceMs: Date.parse(sinceIso),
    untilMs: Date.parse(untilIso),
  };
}