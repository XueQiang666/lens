import { buildReport, normalizeProjectKey } from './engine.mjs';
import { canonicalProjectKey, shortNameMerges } from './project-key.mjs';
import { attachUsage, aggregateProjects, summarize, summarizeSources } from '../recap/aggregate.mjs';
import { queryRecap, recapDayKeys, recapDayKeysBetween } from '../recap/query.mjs';
import { parseRange, RangeInputError } from '../time.mjs';

const MAX_RECAP_DAYS = 3650;
const MEMORY_STATUS = {
  status: 'unavailable',
  message: '记忆源未接入；0.1.100 已移除旧记忆中心，本档案不伪造记忆数据。',
};

export function projectArchiveWindow({ range = '7d', since = null, until = null, timezone = 'Asia/Shanghai', now = new Date() } = {}) {
  if (since || until) {
    const parsed = parseRange({ range: 'custom', since, until, timezone });
    let dayKeys;
    try {
      dayKeys = parsed.since
        ? recapDayKeysBetween(parsed.since, parsed.until ?? now.toISOString(), timezone)
        : recapDayKeys(MAX_RECAP_DAYS, timezone, new Date(parsed.until));
    } catch (error) {
      throw new RangeInputError(String(error?.message ?? error));
    }
    return { days: dayKeys.length, dayKeys };
  }
  if (range === 'today') return { days: 1, dayKeys: null };
  if (range === 'all') throw new RangeInputError('project archive does not support an unbounded window; use 3650d');
  const match = /^([1-9]\d*)d$/.exec(String(range));
  if (!match) throw new RangeInputError(`invalid project archive range: ${range}`);
  const days = Number(match[1]);
  if (!Number.isSafeInteger(days) || days > MAX_RECAP_DAYS) throw new RangeInputError('project archive range exceeds 3650 days');
  return { days, dayKeys: null };
}

export function projectArchiveDays(options = {}) {
  return projectArchiveWindow(options).days;
}

function usageKeys(db) {
  const rows = db.prepare(`SELECT project_key, project_path FROM usage_event
    UNION SELECT project_key, project_path FROM credit_event`).all();
  const normalized = rows.map((row) => normalizeProjectKey(row.project_key, row.project_path));
  const merges = shortNameMerges(normalized.filter(Boolean));
  const keys = new Set(normalized.map((key) => key === null ? '(未归属)' : canonicalProjectKey(key, merges)));
  return { keys, merges };
}

function recapKeys(db) {
  return new Set(db.prepare('SELECT DISTINCT project_key, project_path FROM recap_session').all()
    .map((row) => normalizeProjectKey(row.project_key, row.project_path) ?? '(未归属)'));
}

function sorted(values) {
  return [...values].sort((a, b) => a.localeCompare(b));
}

export function buildProjectAudit(db) {
  const usage = usageKeys(db);
  const recap = recapKeys(db);
  const usageNamed = new Set([...usage.keys].filter((key) => key !== '(未归属)'));
  const recapNamed = new Set([...recap].filter((key) => key !== '(未归属)'));
  const both = new Set([...usageNamed].filter((key) => recapNamed.has(key)));
  const usageOnly = new Set([...usageNamed].filter((key) => !recapNamed.has(key)));
  const recapOnly = new Set([...recapNamed].filter((key) => !usageNamed.has(key)));
  const stored = db.prepare('SELECT key, path, display_name FROM project').all();
  const projects = sorted(new Set([...usageNamed, ...recapNamed])).map((key) => {
    const meta = stored.find((row) => {
      const normalized = normalizeProjectKey(row.key, row.path);
      return normalized === key || canonicalProjectKey(normalized, usage.merges) === key;
    });
    return {
      project_key: key,
      display_name: meta?.display_name || meta?.path || key,
      path: meta?.path ?? null,
      domains: [
        ...(usageNamed.has(key) ? ['usage'] : []),
        ...(recapNamed.has(key) ? ['recap'] : []),
      ],
    };
  });
  return {
    counts: {
      usage_only: usageOnly.size,
      recap_only: recapOnly.size,
      both: both.size,
      unassigned_usage: usage.keys.has('(未归属)'),
      unassigned_recap: recap.has('(未归属)'),
    },
    keys: { usage_only: sorted(usageOnly), recap_only: sorted(recapOnly), both: sorted(both) },
    projects,
    memory: MEMORY_STATUS,
    merge_policy: 'exact-project-key-only',
    note: '两域键不同不会自动合并；用量域沿用既有归一化与唯一短名合并规则。',
  };
}

export function buildProjectArchive(db, { projectKey, range = '7d', since = null, until = null, config, now = new Date() } = {}) {
  if (typeof projectKey !== 'string' || !projectKey.trim()) throw new RangeInputError('project archive requires a project key');
  const key = normalizeProjectKey(projectKey) ?? projectKey.trim();
  const timezone = config?.timezone ?? 'Asia/Shanghai';
  const archiveWindow = projectArchiveWindow({ range, since, until, timezone, now });
  const days = archiveWindow.days;
  const recapWindow = queryRecap(db, { days, dayKeys: archiveWindow.dayKeys, timezone, now });
  attachUsage(db, recapWindow.sessions, { since: recapWindow.sinceMs, until: recapWindow.untilMs });
  const usageFlags = {
    project: key,
    since: recapWindow.sinceIso,
    until: new Date(recapWindow.untilMs - 1).toISOString(),
    limit: 100,
  };
  const usageProject = buildReport(db, { kind: 'project', flags: usageFlags, config });
  const cost = buildReport(db, { kind: 'cost', flags: usageFlags, config });
  const sessions = buildReport(db, { kind: 'session', flags: { ...usageFlags, limit: 8 }, config });
  const recapSessions = recapWindow.sessions.filter((session) =>
    (normalizeProjectKey(session.project, session.projectPath) ?? '(未归属)') === key);
  const todos = recapWindow.todos
    .filter((todo) => (normalizeProjectKey(todo.project) ?? '(未归属)') === key)
    .slice(0, 25)
    .map((todo) => ({ ...todo, ts: new Date(todo.ts).toISOString() }));
  const globalUsage = usageKeys(db);
  const usageRow = usageProject.rows.find((row) => canonicalProjectKey(row.project_key, globalUsage.merges) === key) ?? null;
  return {
    kind: 'project_archive',
    project_key: key,
    window: {
      days,
      since: recapWindow.sinceIso,
      until: recapWindow.untilIso,
      generatedAt: now.toISOString(),
      note: days === MAX_RECAP_DAYS && range === 'all' ? '复盘最长保留窗口为 3650 天' : null,
    },
    usage: {
      status: usageRow ? 'available' : 'no_data',
      project: usageRow,
      cost: { ...cost.summary, models: cost.rows },
      recent_sessions: sessions.rows,
    },
    memory: MEMORY_STATUS,
    recap: {
      status: recapSessions.length ? 'available' : 'no_data',
      summary: summarize(recapSessions),
      bySource: summarizeSources(recapSessions),
      project: aggregateProjects(recapSessions)[0] ?? null,
      sessions: recapSessions.slice(0, 12).map((session) => ({
        session_id: session.sessionId,
        source: session.source,
        display_session_id: session.displaySessionId,
        model: session.model,
        messages: session.human.length,
        tools: session.tools,
        edits: Object.values(session.edits).reduce((sum, count) => sum + count, 0),
        first_ts: Number.isFinite(session.firstTs) ? new Date(session.firstTs).toISOString() : null,
        last_ts: Number.isFinite(session.lastTs) ? new Date(session.lastTs).toISOString() : null,
      })),
      todos,
    },
  };
}
