import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openDatabase } from '../src/db/index.mjs';
import { buildExportMeta, buildReport } from '../src/report/engine.mjs';
import { buildSourceStale } from '../src/realtime/data-risk.mjs';
import { insertEvents } from '../src/store/events.mjs';

const CONFIG = { timezone: 'UTC', sources: { fixture: { enabled: true } }, modelAliases: {}, modelMappings: [] };

test('D110 ordinary export metadata carries canonical filters', () => {
  const db = openDatabase(':memory:');
  try {
    const meta = buildExportMeta(db, {
      kind: 'source', flags: { source: 'fixture', range: '7d', json: true, out: 'ignored', limit: '5' }, config: CONFIG,
    });
    assert.equal(meta.filters, 'range=7d&source=fixture');
  } finally {
    db.close();
  }
});

test('D111 unpriced cost rows keep peak amounts unknown rather than zero', () => {
  const db = openDatabase(':memory:');
  try {
    insertEvents(db, [{ source: 'fixture', event_id: 'e1', ts_utc: '2026-11-20T10:00:00.000Z', model_raw: 'unpriced', input_tokens: 1, output_tokens: 2 }]);
    const report = buildReport(db, { kind: 'cost', flags: {}, config: CONFIG });
    assert.equal(report.rows[0].priced, false);
    assert.equal(report.rows[0].periods.peak_amount, null);
    assert.equal(report.rows[0].periods.offpeak_amount, null);
  } finally {
    db.close();
  }
});

test('D113 future source timestamps never create negative stale ages', () => {
  const db = openDatabase(':memory:');
  try {
    const now = Date.parse('2026-11-27T12:00:00.000Z');
    db.prepare('INSERT INTO source_state(source,cursor_json,updated_at,last_ok_at) VALUES (?,?,?,?)')
      .run('fixture', '{}', new Date(now).toISOString(), new Date(now + 86400000).toISOString());
    assert.deepEqual(buildSourceStale(db, { config: CONFIG, now }), []);
  } finally {
    db.close();
  }
});
