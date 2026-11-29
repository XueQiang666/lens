import { normalizeProjectKey } from '../report/project-key.mjs';
import { addCreditUnit, creditView } from '../report/credits.mjs';
import { todoCandidate } from './parse.mjs';

const EDIT_TOOL_NAMES = new Set(['edit', 'write', 'edit_file', 'write_file', 'apply_patch']);
const editCount = (session) => Object.entries(session.toolNames ?? {})
  .reduce((sum, [name, count]) => sum + (EDIT_TOOL_NAMES.has(name.toLowerCase()) ? count : 0), 0);

// Pending-item hints are deliberately narrow: a candidate must contain one of
// these words, still carries its original sentence for review, and is never a
// committed todo. The LLM stage may only classify these, never invent new ones.

function isoOf(ms) {
  return new Date(ms).toISOString();
}

export function attachUsage(db, sessions, { since, until = null }) {
  const params = [isoOf(since)];
  let clause = `source LIKE 'qoder%' AND ts_utc >= ?`;
  if (until !== null) {
    clause += ' AND ts_utc < ?';
    params.push(isoOf(until));
  }
  const usage = new Map();
  const rows = db.prepare(
    `SELECT session_id, COUNT(*) AS requests, SUM(total_tokens) AS tokens, SUM(credits) AS credits
       FROM usage_event WHERE ${clause} GROUP BY session_id`,
  ).all(...params);
  for (const row of rows) { row.credits_by_unit = Object.create(null); usage.set(row.session_id, row); }
  const usageUnits = db.prepare(
    `SELECT session_id, COALESCE(credit_unit, '') AS credit_unit, SUM(credits) AS credits
       FROM usage_event WHERE ${clause} GROUP BY session_id, credit_unit`,
  ).all(...params);
  const creditUnits = db.prepare(
    `SELECT session_id, COALESCE(credit_unit, '') AS credit_unit, SUM(credits) AS credits
       FROM credit_event WHERE ${clause} GROUP BY session_id, credit_unit`,
  ).all(...params);
  for (const row of [...usageUnits, ...creditUnits]) {
    const current = usage.get(row.session_id) ?? { session_id: row.session_id, requests: 0, tokens: 0, credits: 0, credits_by_unit: Object.create(null) };
    addCreditUnit(current, row.credits, row.credit_unit);
    usage.set(row.session_id, current);
  }
  for (const row of usage.values()) Object.assign(row, creditView(row));

  const keys = new Map();
  for (const row of db.prepare(`SELECT session_id, project_key FROM session WHERE source LIKE 'qoder%'`).all()) {
    keys.set(row.session_id, row.project_key);
  }

  const usageKeyCounts = new Map();
  for (const session of sessions) {
    const key = session.usageSessionId ?? session.sessionId;
    if (key) usageKeyCounts.set(key, (usageKeyCounts.get(key) ?? 0) + 1);
  }
  const storedUsageCounts = new Map();
  for (const row of db.prepare("SELECT meta_json FROM recap_session WHERE source = 'qoder'").all()) {
    try {
      const key = JSON.parse(row.meta_json)?.sessionId;
      if (key) storedUsageCounts.set(key, (storedUsageCounts.get(key) ?? 0) + 1);
    } catch { /* legacy metadata without a usage key */ }
  }

  for (const session of sessions) {
    if (session.source && session.source !== 'qoder') {
      session.requests = null;
      session.tokens = null;
      session.credits = null;
      session.credits_by_unit = {};
    }
    // On-the-fly sessions have no project yet; store-mode sessions already
    // carry the normalized key and must not be recomputed (that would land
    // them in 未归属 whenever the usage table has no matching row).
    const usageKey = session.usageSessionId ?? session.sessionId;
    const uniqueUsageKey = usageKeyCounts.get(usageKey) === 1 && (storedUsageCounts.get(usageKey) ?? 0) <= 1 ? usageKey : null;
    if (!session.project) {
      const raw = keys.get(uniqueUsageKey) || session.projectSlug || session.projectPath || null;
      session.project = normalizeProjectKey(raw, session.projectPath) || '未归属';
    }
    const row = session.source && session.source !== 'qoder' ? null : (uniqueUsageKey ? usage.get(uniqueUsageKey) : null);
    session.requests = row?.requests ?? null;
    session.tokens = row?.tokens ?? null;
    session.credits = row?.credits ?? null;
    session.credits_by_unit = row?.credits_by_unit ?? {};
  }
  return sessions;
}

export function aggregateProjects(sessions) {
  const byProject = new Map();
  for (const session of sessions) {
    if (!session.project) {
      session.project = normalizeProjectKey(session.projectSlug || session.projectPath, session.projectPath) || '未归属';
    }
    const project = byProject.get(session.project) ?? {
      project: session.project,
      sessions: 0,
      subagentSessions: 0,
      human: 0,
      tools: 0,
      bash: 0,
      edits: 0,
      files: new Set(),
      requests: 0,
      tokens: 0,
      credits: 0,
      credits_by_unit: Object.create(null),
      days: new Set(),
    };
    project.sessions += 1;
    if (session.subagent) project.subagentSessions += 1;
    project.human += session.human.length;
    project.tools += session.tools;
    project.bash += session.toolNames.Bash ?? 0;
    project.edits += editCount(session);
    for (const file of Object.keys(session.edits)) project.files.add(file);
    project.requests += session.requests ?? 0;
    project.tokens += session.tokens ?? 0;
    project.credits += session.credits ?? 0;
    for (const [unit, amount] of Object.entries(session.credits_by_unit ?? {})) addCreditUnit(project, amount, unit);
    for (const item of session.human) project.days.add(new Date(item.ts).toDateString());
    byProject.set(session.project, project);
  }
  return [...byProject.values()]
    .map((project) => ({ ...project, ...creditView(project), files: project.files.size, days: project.days.size }))
    .sort((a, b) => b.tools - a.tools || b.human - a.human);
}

export function rankFiles(sessions, limit = 20) {
  const byFile = new Map();
  for (const session of sessions) {
    for (const [file, count] of Object.entries(session.edits)) {
      const entry = byFile.get(file) ?? { file, edits: 0, sessions: 0 };
      entry.edits += count;
      entry.sessions += 1;
      byFile.set(file, entry);
    }
  }
  return [...byFile.values()].sort((a, b) => b.edits - a.edits).slice(0, limit);
}

export function collectTodos(sessions, { limit = 25 } = {}) {
  const todos = [];
  for (const session of sessions) {
    for (const item of session.human) {
      if (!item.clean) continue;
      const todo = todoCandidate(item.text, item.ts);
      if (!todo) continue;
      todos.push({
        ts: todo.ts,
        project: session.project,
        sessionId: session.sessionId,
        displaySessionId: session.displaySessionId,
        source: session.source ?? 'qoder',
        quote: todo.quote,
        textHash: todo.textHash,
      });
    }
  }
  todos.sort((a, b) => a.ts - b.ts);
  return todos.slice(0, limit);
}

export function summarizeSources(sessions) {
  const groups = new Map();
  for (const session of sessions) {
    const source = session.source ?? 'qoder';
    const group = groups.get(source) ?? [];
    group.push(session);
    groups.set(source, group);
  }
  return [...groups.entries()].map(([source, rows]) => {
    const summary = summarize(rows);
    if (source !== 'qoder') {
      summary.requests = null;
      summary.tokens = null;
      summary.credits = null;
      summary.credits_by_unit = {};
    }
    summary.edits = rows.reduce((sum, session) => sum + editCount(session), 0);
    return { source, ...summary };
  }).sort((a, b) => a.source.localeCompare(b.source));
}

export function summarize(sessions) {
  const totals = { sessions: sessions.length, subagentSessions: 0, human: 0, tools: 0, edits: 0, requests: 0, tokens: 0, credits: 0, credits_by_unit: Object.create(null), days: 0 };
  const days = new Set();
  for (const session of sessions) {
    if (session.subagent) totals.subagentSessions += 1;
    totals.human += session.human.length;
    totals.tools += session.tools;
    totals.edits += editCount(session);
    totals.requests += session.requests ?? 0;
    totals.tokens += session.tokens ?? 0;
    totals.credits += session.credits ?? 0;
    for (const [unit, amount] of Object.entries(session.credits_by_unit ?? {})) addCreditUnit(totals, amount, unit);
    for (const item of session.human) days.add(new Date(item.ts).toDateString());
  }
  totals.days = days.size;
  return { ...totals, ...creditView(totals) };
}