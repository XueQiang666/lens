import { ratio } from '../stats.mjs';

export const STATUS_SEMANTICS = Object.freeze({
  completed: '请求正常完成',
  error: '请求失败：源报告错误（WorkBuddy model_error / ZCode error 状态）',
  interrupt: '生成中途被打断：响应未完整结束（WorkBuddy finish_flag=interrupt）',
  cancelled: '请求被取消：含用户主动取消（ZCode status=cancelled），属浪费性消耗',
  manualStop: '用户手动停止整个任务（WorkBuddy finish_flag=manualStop）',
  unknown: '源未记录状态',
});

export function build(ctx) {
  const { db, kind, range, clause, params } = ctx;
  const cells = db.prepare(`SELECT COALESCE(status, 'unknown') AS status, source, COUNT(*) AS requests,
                SUM(CASE WHEN stop_reason = 'max_tokens' THEN 1 ELSE 0 END) AS truncated
         FROM usage_event ${clause}
         GROUP BY COALESCE(status, 'unknown'), source`).all(...params);
  const sourceTotals = new Map();
  const truncatedTotals = new Map();
  const byStatus = new Map();
  for (const cell of cells) {
    sourceTotals.set(cell.source, (sourceTotals.get(cell.source) ?? 0) + cell.requests);
    const row = byStatus.get(cell.status) ?? { status: cell.status, semantics: STATUS_SEMANTICS[cell.status] ?? '源自定义状态（未收录语义）', total: 0, truncated: 0, bySource: {} };
    row.total += cell.requests;
    row.truncated += cell.truncated;
    row.bySource[cell.source] = cell.requests;
    byStatus.set(cell.status, row);
    if (cell.truncated > 0) truncatedTotals.set(cell.source, (truncatedTotals.get(cell.source) ?? 0) + cell.truncated);
  }
  const sources = [...sourceTotals.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([source]) => source);
  const rows = [...byStatus.values()].sort((a, b) => (a.status === 'completed' ? 1 : 0) - (b.status === 'completed' ? 1 : 0) || b.total - a.total || a.status.localeCompare(b.status));
  const truncatedBySource = [...truncatedTotals.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([source, requests]) => ({ source, requests }));
  const totalRequests = rows.reduce((a, row) => a + row.total, 0);
  const nonCompleted = rows.filter((row) => row.status !== 'completed').reduce((a, row) => a + row.total, 0);
  return { kind, range, sources, rows, truncatedBySource, summary: {
    totalRequests,
    nonCompleted,
    nonCompletedRatio: ratio(nonCompleted, totalRequests),
    truncated: rows.reduce((a, row) => a + row.truncated, 0),
    crossSourceTokenSum: null,
    note: '状态语义见各行注释；截断＝stop_reason 为 max_tokens（输出触顶被截），可能发生在 completed 请求内',
  } };
}
