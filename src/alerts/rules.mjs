// Threshold rules for the alert layer. Pure evaluation over the database plus
// the batch of freshly inserted events; notification policy (mute, tray,
// badge) lives elsewhere — history is always recorded, mute only silences.
//
// Defaults are grounded in the phase-2 snapshot evidence: qoder-desktop's
// 22.5s average ttft is the anomaly worth catching (30s threshold), and the
// observed error baseline is well under 1% (20% over the last 50 requests is
// a real incident, not noise). Daily budgets are per-source and off by
// default: cross-source token sums are forbidden, so there is no global budget.
import { localDayKey } from '../time.mjs';
import { alertExistsToday, lastAlertAt } from '../store/alerts.mjs';

export const ALERT_DEFAULTS = Object.freeze({
  requestTokens: 100000,
  ttftMs: 30000,
  errorRate: 0.2,
  errorRateWindow: 50,
  errorRateMinSample: 10,
  cooldownMinutes: 60,
  dailyTokenBudget: Object.freeze({}),
});

export const ALERT_KINDS = Object.freeze(['daily_budget', 'request_tokens', 'ttft', 'error_rate']);
const FAILURE_STATUSES = new Set(['error', 'interrupt', 'cancelled', 'manualStop', 'content_filter']);

export function assertAlertWindow(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label} must be a positive safe integer`);
  return value;
}

export function alertThresholds(config) {
  const user = config?.alerts ?? {};
  const thresholds = {
    ...ALERT_DEFAULTS,
    ...user,
    dailyTokenBudget: { ...(user.dailyTokenBudget ?? {}) },
  };
  for (const [key, label] of [
    ['requestTokens', 'requestTokens'], ['ttftMs', 'ttftMs'], ['cooldownMinutes', 'cooldownMinutes'],
  ]) {
    if (!Number.isFinite(thresholds[key]) || thresholds[key] < 0) {
      throw new Error(`${label} must be a non-negative number`);
    }
  }
  if (!Number.isFinite(thresholds.errorRate) || thresholds.errorRate < 0 || thresholds.errorRate > 1) {
    throw new Error('errorRate must be a number between 0 and 1');
  }
  assertAlertWindow(thresholds.errorRateWindow, 'errorRateWindow');
  assertAlertWindow(thresholds.errorRateMinSample, 'errorRateMinSample');
  for (const [source, budget] of Object.entries(thresholds.dailyTokenBudget)) {
    if (!Number.isFinite(budget) || budget < 0) throw new Error(`dailyTokenBudget.${source} must be a non-negative number`);
  }
  return thresholds;
}

export function evaluateAlerts(db, { config, newEvents = [], now = new Date().toISOString() }) {
  if (!newEvents.length) return [];
  const t = alertThresholds(config);
  assertAlertWindow(t.errorRateWindow, 'errorRateWindow');
  assertAlertWindow(t.errorRateMinSample, 'errorRateMinSample');
  const timezone = config?.timezone ?? 'Asia/Shanghai';
  const day = localDayKey(now, timezone);
  const nowMs = Date.parse(now);
  const cooldownMs = t.cooldownMinutes * 60000;
  const activeSources = [...new Set(newEvents.map((e) => e.source).filter(Boolean))];
  const alerts = [];
  const fired = new Set();

  const suppressed = (kind, source) => {
    const key = `${kind}|${source}`;
    if (fired.has(key)) return true;
    const last = lastAlertAt(db, kind, source);
    return last !== null && nowMs - Date.parse(last) < cooldownMs;
  };
  const emit = (kind, source, value, threshold, message) => {
    fired.add(`${kind}|${source}`);
    alerts.push({ kind, source, value, threshold, message, ts_utc: now, ts_local_day: day });
  };

  for (const event of newEvents) {
    if (!event.source) continue;
    if (event.total_tokens > t.requestTokens && !suppressed('request_tokens', event.source)) {
      emit('request_tokens', event.source, event.total_tokens, t.requestTokens, `单请求 token 超限：${event.total_tokens} > ${t.requestTokens}`);
    }
    if (event.ttft_ms > t.ttftMs && !suppressed('ttft', event.source)) {
      emit('ttft', event.source, event.ttft_ms, t.ttftMs, `首字时延超限：${event.ttft_ms}ms > ${t.ttftMs}ms`);
    }
  }

  for (const source of activeSources) {
    const budget = t.dailyTokenBudget[source];
    if (Number.isFinite(budget) && budget > 0 && !alertExistsToday(db, 'daily_budget', source, day)) {
      const total = db.prepare('SELECT COALESCE(SUM(total_tokens), 0) AS t FROM usage_event WHERE source = ? AND ts_local_day = ?').get(source, day).t;
      if (total > budget) {
        emit('daily_budget', source, total, budget, `今日 token 预算超限：${total} > ${budget}`);
      }
    }
    if (!suppressed('error_rate', source)) {
      const recent = db.prepare('SELECT status FROM usage_event WHERE source = ? ORDER BY ts_utc DESC LIMIT ?').all(source, t.errorRateWindow);
      if (recent.length >= t.errorRateMinSample) {
        const bad = recent.filter((r) => FAILURE_STATUSES.has(r.status ?? 'unknown')).length;
        const rate = bad / recent.length;
        if (rate > t.errorRate) {
          emit('error_rate', source, rate, t.errorRate, `错误率 ${(rate * 100).toFixed(1)}% 超阈值 ${(t.errorRate * 100).toFixed(1)}%（最近 ${recent.length} 次请求，已知失败 ${bad} 次）`);
        }
      }
    }
  }

  return alerts;
}