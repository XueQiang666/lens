import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openDatabase } from '../src/db/index.mjs';
import { buildFilters, buildCreditFilter } from '../src/report/context.mjs';
import { buildReport } from '../src/report/engine.mjs';
import { getReportKind, reportKinds } from '../src/report/kinds/index.mjs';
import { build as buildHourly } from '../src/report/kinds/hourly.mjs';
import { insertEvents } from '../src/store/events.mjs';

test('report registry covers every kind and unknown kinds keep their error', () => {
  assert.deepEqual(Object.keys(reportKinds).sort(), ['activity', 'agent', 'billing', 'calendar', 'composition', 'cost', 'daily', 'heatmap', 'hourly', 'latency', 'matrix', 'model', 'monthly', 'project', 'reconcile', 'session', 'source', 'status', 'weekhours', 'weekly'].sort());
  for (const handler of Object.values(reportKinds)) assert.equal(typeof handler.build, 'function');
  assert.equal(getReportKind('missing'), null);
  const db = openDatabase(':memory:');
  try {
    assert.throws(() => buildReport(db, { kind: 'missing', flags: {}, config: { timezone: 'UTC' } }), /unknown report kind: missing/);
  } finally {
    db.close();
  }
});

test('an individual report kind builds without importing the engine', () => {
  const db = openDatabase(':memory:');
  try {
    insertEvents(db, [{ source: 'fixture', event_id: 'e1', ts_utc: '2026-11-20T10:00:00.000Z', input_tokens: 1, output_tokens: 2 }]);
    const flags = {};
    const config = { timezone: 'UTC' };
    const filters = buildFilters(flags, config, db);
    const creditFilter = buildCreditFilter(flags, config, db);
    const report = buildHourly({ db, kind: 'hourly', flags, config, ...filters, creditFilter });
    assert.equal(report.kind, 'hourly');
    assert.equal(report.hourCount, 24);
    assert.equal(report.rows[10].requests, 1);
  } finally {
    db.close();
  }
});
