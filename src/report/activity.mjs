import { parseRange } from '../time.mjs';

function flagString(flags, key) {
  return typeof flags?.[key] === 'string' && flags[key] ? flags[key] : null;
}

export function buildActivityFilter(flags = {}, config = {}) {
  const where = [];
  const params = [];
  const source = flagString(flags, 'source');
  const sessionId = flagString(flags, 'session');
  const agent = flagString(flags, 'agent');
  const quality = flagString(flags, 'quality');
  if (source) {
    where.push('source = ?');
    params.push(source);
  }
  if (sessionId) {
    where.push('session_id = ?');
    params.push(sessionId);
  }
  if (agent) {
    where.push('agent_role = ?');
    params.push(agent);
  }
  if (quality === 'estimated') {
    where.push("token_quality = 'estimated'");
  }
  const excluded = Boolean(flagString(flags, 'model') || flagString(flags, 'project') || flagString(flags, 'status')
    || flagString(flags, 'timing-quality') || flagString(flags, 'stop-reason') || (quality && quality !== 'estimated'));
  const range = parseRange({
    range: flagString(flags, 'range') ?? 'all',
    since: flagString(flags, 'since'),
    until: flagString(flags, 'until'),
    timezone: config.timezone,
  });
  if (range.since) {
    where.push('started_at >= ?');
    params.push(range.since);
  }
  if (range.until) {
    where.push('started_at <= ?');
    params.push(range.until);
  }
  if (excluded) return { clause: 'WHERE 0', params: [], range };
  return { clause: where.length ? `WHERE ${where.join(' AND ')}` : '', params, range };
}

export function buildActivityAggregates(db, { flags = {}, config = {}, groupBy, limit = 50 } = {}) {
  const { clause, params } = buildActivityFilter(flags, config);
  const boundedLimit = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(1000, Math.trunc(Number(limit)))) : 50;
  const selects = {
    source: `source, COUNT(*) AS activity_sessions`,
    daily: `started_local_day AS ts_local_day, COUNT(*) AS activity_sessions`,
    session: `source, session_id, MIN(started_at) AS first_ts, MAX(started_at) AS last_ts, COUNT(*) AS activity_sessions`,
    agent: `source, COALESCE(agent_role, 'unknown') AS agent_role, COUNT(*) AS activity_sessions`,
  };
  const group = {
    source: 'source',
    daily: 'started_local_day',
    session: 'source, session_id',
    agent: `source, COALESCE(agent_role, 'unknown')`,
  }[groupBy];
  if (!group) return [];
  return db.prepare(`SELECT ${selects[groupBy]},
      0 AS requests,
      COALESCE(SUM(visible_input_replay_tokens), 0) AS input_tokens,
      0 AS cache_read_tokens,
      0 AS cache_write_tokens,
      COALESCE(SUM(visible_assistant_output_tokens), 0) AS output_tokens,
      0 AS reasoning_tokens,
      COALESCE(SUM(visible_total_replay_tokens), 0) AS total_tokens,
      0 AS credits,
      COALESCE(SUM(records_total), 0) AS records_total,
      0 AS estimated_requests,
      NULL AS avg_ttft_ms,
      NULL AS avg_duration_ms,
      NULL AS avg_output_tps
    FROM activity_session ${clause}
    GROUP BY ${group}
    ORDER BY total_tokens DESC
    LIMIT ?`).all(...params, boundedLimit).map((row) => ({
      ...row,
      activity_only: true,
      non_billable: true,
      estimated_ratio: 1,
    }));
}

export function buildActivityReport(db, { flags = {}, config = {} } = {}) {
  const { clause, params, range } = buildActivityFilter(flags, config);
  const requestedLimit = Number(flagString(flags, 'limit') ?? 100);
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(1000, Math.trunc(requestedLimit))) : 100;
  const rows = db.prepare(`SELECT * FROM activity_session ${clause}
    ORDER BY visible_total_replay_tokens DESC, started_at DESC, session_id, agent_id
    LIMIT ?`).all(...params, limit);
  const totals = db.prepare(`SELECT
    COUNT(*) AS sessions,
    COUNT(DISTINCT session_id) AS conversations,
    COALESCE(SUM(records_total), 0) AS records_total,
    COALESCE(SUM(user_records), 0) AS user_records,
    COALESCE(SUM(assistant_records), 0) AS assistant_records,
    COALESCE(SUM(tool_records), 0) AS tool_records,
    COALESCE(SUM(visible_user_tokens), 0) AS visible_user_tokens,
    COALESCE(SUM(visible_assistant_output_tokens), 0) AS visible_assistant_output_tokens,
    COALESCE(SUM(visible_tool_result_tokens), 0) AS visible_tool_result_tokens,
    COALESCE(SUM(visible_input_replay_tokens), 0) AS visible_input_replay_tokens,
    COALESCE(SUM(visible_total_replay_tokens), 0) AS visible_total_replay_tokens,
    COALESCE(SUM(CASE WHEN started_at IS NULL THEN 1 ELSE 0 END), 0) AS unknown_started_at
    FROM activity_session ${clause}`).get(...params);
  const byDay = db.prepare(`SELECT COALESCE(started_local_day, 'unknown') AS day,
    COUNT(*) AS sessions,
    COALESCE(SUM(records_total), 0) AS records_total,
    COALESCE(SUM(visible_input_replay_tokens), 0) AS visible_input_replay_tokens,
    COALESCE(SUM(visible_assistant_output_tokens), 0) AS visible_assistant_output_tokens,
    COALESCE(SUM(visible_total_replay_tokens), 0) AS visible_total_replay_tokens
    FROM activity_session ${clause}
    GROUP BY COALESCE(started_local_day, 'unknown')
    ORDER BY day`).all(...params);
  return {
    kind: 'activity',
    range,
    rows,
    byDay,
    summary: {
      ...totals,
      tokenQuality: 'estimated',
      calibrationStatus: 'uncalibrated',
      estimateMethod: 'doubao-visible-replay-v1',
      note: '豆包工作会话活动统计；token 为可见转录全量回放粗估，按会话创建日归属，不含系统提示/工具定义/隐藏上下文，未模拟上游截断；不是请求数、积分或账单。',
    },
  };
}
