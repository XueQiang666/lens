import { normalizeProjectKey } from '../report/project-key.mjs';
import { TODO_RE } from './parse.mjs';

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
  for (const row of rows) usage.set(row.session_id, row);
  const creditRows = db.prepare(
    `SELECT session_id, SUM(credits) AS credits
       FROM credit_event WHERE ${clause} GROUP BY session_id`,
  ).all(...params);
  for (const row of creditRows) {
    const current = usage.get(row.session_id) ?? { session_id: row.session_id, requests: 0, tokens: 0, credits: 0 };
    current.credits += row.credits ?? 0;
    usage.set(row.session_id, current);
  }

  const keys = new Map();
  for (const row of db.prepare(`SELECT session_id, project_key FROM session WHERE source LIKE 'qoder%'`).all()) {
    keys.set(row.session_id, row.project_key);
  }

  for (const session of sessions) {
    // On-the-fly sessions have no project yet; store-mode sessions already
    // carry the normalized key and must not be recomputed (that would land
    // them in 未归属 whenever the usage table has no matching row).
    if (!session.project) {
      const raw = keys.get(session.sessionId) || session.projectSlug || session.projectPath || null;
      session.project = normalizeProjectKey(raw, session.projectPath) || '未归属';
    }
    const row = usage.get(session.sessionId);
    session.requests = row?.requests ?? null;
    session.tokens = row?.tokens ?? null;
    session.credits = row?.credits ?? null;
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
      days: new Set(),
    };
    project.sessions += 1;
    if (session.subagent) project.subagentSessions += 1;
    project.human += session.human.length;
    project.tools += session.tools;
    project.bash += session.toolNames.Bash ?? 0;
    project.edits += (session.toolNames.Edit ?? 0) + (session.toolNames.Write ?? 0);
    for (const file of Object.keys(session.edits)) project.files.add(file);
    project.requests += session.requests ?? 0;
    project.tokens += session.tokens ?? 0;
    project.credits += session.credits ?? 0;
    for (const item of session.human) project.days.add(new Date(item.ts).toDateString());
    byProject.set(session.project, project);
  }
  return [...byProject.values()]
    .map((project) => ({ ...project, files: project.files.size, days: project.days.size }))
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
      if (!TODO_RE.test(item.text)) continue;
      todos.push({
        ts: item.ts,
        project: session.project,
        sessionId: session.sessionId,
        quote: item.text.slice(0, 60),
      });
    }
  }
  todos.sort((a, b) => a.ts - b.ts);
  return todos.slice(0, limit);
}

export function summarize(sessions) {
  const totals = { sessions: sessions.length, subagentSessions: 0, human: 0, tools: 0, requests: 0, tokens: 0, credits: 0, days: 0 };
  const days = new Set();
  for (const session of sessions) {
    if (session.subagent) totals.subagentSessions += 1;
    totals.human += session.human.length;
    totals.tools += session.tools;
    totals.requests += session.requests ?? 0;
    totals.tokens += session.tokens ?? 0;
    totals.credits += session.credits ?? 0;
    for (const item of session.human) days.add(new Date(item.ts).toDateString());
  }
  totals.days = days.size;
  return totals;
}