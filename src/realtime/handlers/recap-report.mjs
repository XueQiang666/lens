import { RangeInputError, localDayKey } from '../../time.mjs';
import { queryRecap } from '../../recap/query.mjs';
import { TODO_STATUSES } from '../../recap/todo-state.mjs';
import { aggregateProjects, attachUsage, rankFiles, summarize, summarizeSources } from '../../recap/aggregate.mjs';

// The read-only recap window for the client. Bodies are not stored, so the
// payload carries counts only; `dataThrough` tells the UI how fresh capture is.

function isoOrNull(ts) {
  return Number.isFinite(ts) ? new Date(ts).toISOString() : null;
}

export function buildRecapReport(db, { days, config, todoFilters = {}, now = new Date() }) {
  const timezone = config.timezone ?? 'Asia/Shanghai';
  const window = queryRecap(db, { days, timezone, now });
  const status = typeof todoFilters.status === 'string' ? todoFilters.status : '';
  const source = typeof todoFilters.source === 'string' ? todoFilters.source : '';
  const project = typeof todoFilters.project === 'string' ? todoFilters.project : '';
  if (status && !TODO_STATUSES.includes(status)) throw new RangeInputError(`invalid todo status: ${status}`);
  const scopedTodos = window.todos.filter((todo) =>
    (!source || todo.source === source) && (!project || todo.project === project));
  const statusTodos = scopedTodos.filter((todo) => !status || todo.status === status);
  const todos = statusTodos;
  const todayKey = localDayKey(now.toISOString(), timezone);
  const todayTodos = statusTodos.filter((todo) =>
    localDayKey(new Date(todo.ts).toISOString(), timezone) === todayKey
    && (status ? true : ['candidate', 'confirmed'].includes(todo.status)));
  attachUsage(db, window.sessions, { since: window.sinceMs, until: window.untilMs });
  const totals = summarize(window.sessions);
  totals.days = window.activeDays;
  const projects = aggregateProjects(window.sessions);
  const files = rankFiles(window.sessions, 12);
  const latest = db.prepare('SELECT MAX(last_ts) AS ts FROM recap_day').get();
  const sessions = window.sessions.slice(0, 200).map((session) => ({
    session_id: session.sessionId,
    source: session.source,
    display_session_id: session.displaySessionId,
    project: session.project,
    subagent: session.subagent,
    model: session.model,
    messages: session.human.length,
    tools: session.tools,
    requests: session.requests,
    tokens: session.tokens,
    credits: session.credits,
    first_ts: isoOrNull(session.firstTs),
    last_ts: isoOrNull(session.lastTs),
    top_files: Object.entries(session.edits)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([file, count]) => ({ file, count })),
  }));
  return {
    kind: 'recap',
    days,
    window: { since: window.sinceIso, until: window.untilIso, keys: window.dayKeys },
    totals,
    bySource: summarizeSources(window.sessions),
    projects,
    files,
    todos,
    todayTodos,
    todoFilters: { status, source, project },
    todoFacets: {
      sources: [...new Set(window.todos.map((todo) => todo.source).filter(Boolean))].sort(),
      projects: [...new Set(window.todos.map((todo) => todo.project).filter(Boolean))].sort(),
    },
    skills: window.skills,
    sessions,
    dataThrough: latest?.ts ?? null,
  };
}
