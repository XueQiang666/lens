import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { upsertCreditEvents } from '../src/store/credits.mjs';
import { TEST_AUTH_TOKEN, authHeaders, makeTempHome } from './helpers.mjs';

function get(port, path, headers = authHeaders()) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

test('api credits returns the Qoder turn ledger and keeps boot authentication', async () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  upsertCreditEvents(db, [{
    source: 'qoder', event_id: 'turn:s1:turn-1', session_id: 's1', turn_id: 'turn-1',
    project_key: 'D-workspace-lens', model_raw: 'dfmodel', model_display: 'dfmodel', provider: 'qoder-cn',
    ts_utc: '2026-11-24T10:00:00.000Z', credits: 12.5, credit_unit: 'qoder-credit', status: 'completed',
  }], { timezone: 'Asia/Shanghai' });
  closeDatabase(db);
  const server = createRealtimeServer({
    authToken: TEST_AUTH_TOKEN, dbPath, config: { timezone: 'Asia/Shanghai' },
    ring: new RingBuffer(10), port: 0,
  });
  const port = await server.listen();
  try {
    const unauthorized = await get(port, '/api/credits?range=all&rows=1', {});
    assert.equal(unauthorized.status, 401);
    const response = await get(port, '/api/credits?range=all&rows=1&source=qoder');
    assert.equal(response.status, 200);
    const data = JSON.parse(response.body);
    assert.equal(data.kind, 'credits');
    assert.equal(data.summary.entries, 1);
    assert.equal(data.summary.credits, 12.5);
    assert.equal(data.summary.requests, 0);
    assert.equal(data.rows[0].turn_id, 'turn-1');
    assert.equal(data.rows[0].provenance, 'credit_event');
    const bad = await get(port, '/api/credits?range=invalid');
    assert.equal(bad.status, 400);
    const badCursor = await get(port, '/api/credits?range=all&rows=1&cursor=not-a-cursor');
    assert.equal(badCursor.status, 400);
    const requestOnly = await get(port, '/api/credits?range=all&rows=1&stop-reason=end_turn');
    assert.equal(requestOnly.status, 200);
    assert.equal(JSON.parse(requestOnly.body).summary.entries, 0);
  } finally {
    await server.close();
    cleanup();
  }
});
