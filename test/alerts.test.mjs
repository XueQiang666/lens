import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ALERT_DEFAULTS, alertThresholds, evaluateAlerts } from '../src/alerts/rules.mjs';
import { insertAlert, listAlerts, lastAlertAt, alertExistsToday } from '../src/store/alerts.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { localDayKey } from '../src/time.mjs';
import { makeTempHome } from './helpers.mjs';

const TZ = 'Asia/Shanghai';
const NOW = '2026-11-20T06:00:00.000Z'; // 14:00 local
const TODAY = localDayKey(NOW, TZ);

function event(overrides = {}) {
  return {
    source: 'zcode',
    event_id: `e-${Math.random().toString(36).slice(2)}`,
    session_id: 's1',
    project_key: 'p1',
    ts_utc: NOW,
    model_raw: 'glm',
    model_display: 'GLM',
    input_tokens: 100,
    output_tokens: 10,
    token_quality: 'recorded',
    timing_quality: 'exact',
    status: 'completed',
    ...overrides,
  };
}

function withDb(fn, events = []) {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  if (events.length) insertEvents(db, events, { timezone: TZ });
  try {
    fn(db);
  } finally {
    closeDatabase(db);
    cleanup();
  }
}

test('D147 alert thresholds reject out-of-range values instead of silently disabling rules', () => {
  for (const alerts of [
    { requestTokens: -1 }, { ttftMs: -1 }, { errorRate: 2 }, { errorRate: -0.1 },
    { cooldownMinutes: -1 }, { errorRateWindow: 0 }, { errorRateMinSample: 1.5 },
    { dailyTokenBudget: { fixture: -1 } },
  ]) {
    assert.throws(() => alertThresholds({ alerts }), /positive|non-negative|between 0 and 1/i, JSON.stringify(alerts));
  }
});

test('alert defaults are evidence-based and config merges over them', () => {
  assert.equal(ALERT_DEFAULTS.requestTokens, 100000);
  assert.equal(ALERT_DEFAULTS.ttftMs, 30000);
  assert.equal(ALERT_DEFAULTS.errorRate, 0.2);
  assert.equal(ALERT_DEFAULTS.errorRateWindow, 50);
  assert.equal(ALERT_DEFAULTS.cooldownMinutes, 60);
  assert.deepEqual(ALERT_DEFAULTS.dailyTokenBudget, {});
  const merged = alertThresholds({ alerts: { requestTokens: 5, dailyTokenBudget: { qoder: 900 } } });
  assert.equal(merged.requestTokens, 5);
  assert.equal(merged.ttftMs, 30000);
  assert.deepEqual(merged.dailyTokenBudget, { qoder: 900 });
});

test('request token and ttft thresholds fire on new events with Chinese messages', () => {
  withDb((db) => {
    const big = event({ total_tokens: 150000, ttft_ms: 45000 });
    const alerts = evaluateAlerts(db, { config: { timezone: TZ }, newEvents: [big], now: NOW });
    const kinds = alerts.map((a) => a.kind).sort();
    assert.deepEqual(kinds, ['request_tokens', 'ttft']);
    const tokens = alerts.find((a) => a.kind === 'request_tokens');
    assert.equal(tokens.source, 'zcode');
    assert.equal(tokens.value, 150000);
    assert.equal(tokens.threshold, 100000);
    assert.ok(tokens.message.includes('单请求'));
    const ttft = alerts.find((a) => a.kind === 'ttft');
    assert.equal(ttft.value, 45000);
    assert.ok(ttft.message.includes('首字'));
    assert.equal(tokens.ts_local_day, TODAY);
  });
});

test('cooldown suppresses repeat alerts per kind and source', () => {
  withDb((db) => {
    const big = event({ total_tokens: 150000 });
    const recent = new Date(Date.parse(NOW) - 10 * 60000).toISOString();
    insertAlert(db, { kind: 'request_tokens', source: 'zcode', ts_utc: recent, ts_local_day: TODAY, value: 150000, threshold: 100000, message: 'x' });
    assert.deepEqual(evaluateAlerts(db, { config: { timezone: TZ }, newEvents: [big], now: NOW }), []);
    const old = new Date(Date.parse(NOW) - 120 * 60000).toISOString();
    db.prepare('UPDATE alert SET ts_utc = ?').run(old);
    const alerts = evaluateAlerts(db, { config: { timezone: TZ }, newEvents: [big], now: NOW });
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].kind, 'request_tokens');
  });
});

test('daily budget is per-source, counts the local day, and fires once per day', () => {
  const seed = [
    event({ event_id: 'b1', input_tokens: 600, output_tokens: 100 }),
    event({ event_id: 'b2', input_tokens: 600, output_tokens: 100 }),
    event({ event_id: 'other', source: 'qoder', input_tokens: 9000, output_tokens: 900 }),
  ];
  withDb((db) => {
    const config = { timezone: TZ, alerts: { dailyTokenBudget: { zcode: 1000 } } };
    const fresh = event({ event_id: 'b3' });
    insertEvents(db, [fresh], { timezone: TZ }); // collector contract: evaluate after insert
    const alerts = evaluateAlerts(db, { config, newEvents: [fresh], now: NOW });
    const budget = alerts.filter((a) => a.kind === 'daily_budget');
    assert.equal(budget.length, 1);
    assert.equal(budget[0].source, 'zcode');
    assert.equal(budget[0].value, 1510, '700 twice plus the fresh 110; qoder has no budget');
    assert.equal(budget[0].threshold, 1000);
    insertAlert(db, { ...budget[0], message: budget[0].message });
    const next = event({ event_id: 'b4' });
    insertEvents(db, [next], { timezone: TZ });
    const again = evaluateAlerts(db, { config, newEvents: [next], now: NOW });
    assert.equal(again.filter((a) => a.kind === 'daily_budget').length, 0, 'one budget alert per source per day');
  }, seed);
});

test('error rate uses the recent window with a minimum sample', () => {
  const seed = [];
  for (let i = 0; i < 50; i += 1) {
    seed.push(event({ event_id: `h${i}`, ts_utc: new Date(Date.parse(NOW) - (50 - i) * 60000).toISOString(), status: i < 15 ? 'error' : 'completed' }));
  }
  withDb((db) => {
    const trigger = event({ event_id: 'trigger' });
    insertEvents(db, [trigger], { timezone: TZ });
    const alerts = evaluateAlerts(db, { config: { timezone: TZ }, newEvents: [trigger], now: NOW });
    const rate = alerts.filter((a) => a.kind === 'error_rate');
    assert.equal(rate.length, 1);
    assert.equal(rate[0].source, 'zcode');
    assert.ok(Math.abs(rate[0].value - 14 / 50) < 1e-9, 'window keeps the newest 50 rows: the oldest error slides out, the completed trigger slides in');
    assert.ok(rate[0].message.includes('错误率'));
  }, seed);
  const few = [event({ event_id: 'f1', status: 'error' }), event({ event_id: 'f2', status: 'error' }), event({ event_id: 'f3' })];
  withDb((db) => {
    const trigger = event({ event_id: 'f4' });
    insertEvents(db, [trigger], { timezone: TZ });
    const alerts = evaluateAlerts(db, { config: { timezone: TZ }, newEvents: [trigger], now: NOW });
    assert.equal(alerts.filter((a) => a.kind === 'error_rate').length, 0, 'below minimum sample stays silent');
  }, few);
});

test('D74 error rate separates completed, failed and unknown statuses', () => {
  const unknown = Array.from({ length: 10 }, (_, index) => event({ event_id: `u${index}`, status: 'unknown' }));
  withDb((db) => {
    const trigger = event({ event_id: 'unknown-trigger', status: 'unknown' });
    insertEvents(db, [trigger], { timezone: TZ });
    assert.deepEqual(evaluateAlerts(db, { config: { timezone: TZ }, newEvents: [trigger], now: NOW })
      .filter((alert) => alert.kind === 'error_rate'), [], 'unknown is not a failed request');
  }, unknown);

  const mixed = [
    ...Array.from({ length: 2 }, (_, index) => event({ event_id: `e${index}`, status: 'error' })),
    ...Array.from({ length: 8 }, (_, index) => event({ event_id: `x${index}`, status: 'unknown' })),
  ];
  withDb((db) => {
    const trigger = event({ event_id: 'mixed-trigger', status: 'completed' });
    insertEvents(db, [trigger], { timezone: TZ });
    const alerts = evaluateAlerts(db, { config: { timezone: TZ, alerts: { errorRateWindow: 11 } }, newEvents: [trigger], now: NOW })
      .filter((alert) => alert.kind === 'error_rate');
    assert.equal(alerts.length, 0, '2 known failures out of 11 is not above the 20% threshold');
  }, mixed);
});

test('D81 alert insertion uses the configured day and atomically deduplicates daily budgets', () => {
  withDb((db) => {
    const timestamp = '2026-11-25T02:00:00.000Z';
    const first = insertAlert(db, {
      kind: 'daily_budget', source: 'zcode', ts_utc: timestamp, value: 101, threshold: 100, message: 'budget',
    }, { timezone: 'America/Los_Angeles' });
    assert.equal(first.ts_local_day, '2026-11-24');
    const duplicate = insertAlert(db, {
      kind: 'daily_budget', source: 'zcode', ts_utc: timestamp, ts_local_day: '2026-11-24', value: 102, threshold: 100, message: 'duplicate',
    });
    assert.equal(duplicate, null);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM alert WHERE kind='daily_budget' AND source='zcode' AND ts_local_day='2026-11-24'").get().c, 1);
  });
});

test('error-rate window sizes are validated before reaching SQLite', () => {
  withDb((db) => {
    assert.throws(
      () => evaluateAlerts(db, {
        config: { timezone: TZ, alerts: { errorRateWindow: 0.5 } },
        newEvents: [event()],
        now: NOW,
      }),
      /errorRateWindow.*positive safe integer/,
    );
  });
});

test('no new events means no evaluation and mute does not change rule output', () => {
  withDb((db) => {
    assert.deepEqual(evaluateAlerts(db, { config: { timezone: TZ }, newEvents: [], now: NOW }), []);
    const big = event({ total_tokens: 150000 });
    const muted = evaluateAlerts(db, { config: { timezone: TZ, alerts: { muted: true } }, newEvents: [big], now: NOW });
    assert.equal(muted.length, 1, 'mute silences notifications, not history');
  });
});

test('alert store inserts, lists newest first, filters and answers dedup queries', () => {
  withDb((db) => {
    const a = insertAlert(db, { kind: 'ttft', source: 'zcode', ts_utc: NOW, ts_local_day: TODAY, value: 45000, threshold: 30000, message: '首字' });
    const b = insertAlert(db, { kind: 'request_tokens', source: 'qoder', ts_utc: new Date(Date.parse(NOW) + 60000).toISOString(), ts_local_day: TODAY, value: 1, threshold: 2, message: '单请求' });
    assert.ok(b.id > a.id);
    const all = listAlerts(db, {});
    assert.equal(all.length, 2);
    assert.equal(all[0].id, b.id);
    assert.equal(listAlerts(db, { kind: 'ttft' }).length, 1);
    assert.equal(listAlerts(db, { limit: 1 }).length, 1);
    assert.equal(lastAlertAt(db, 'ttft', 'zcode'), NOW);
    assert.equal(lastAlertAt(db, 'ttft', 'qoder'), null);
    assert.equal(alertExistsToday(db, 'ttft', 'zcode', TODAY), true);
    assert.equal(alertExistsToday(db, 'ttft', 'zcode', '2026-11-19'), false);
  });
});