import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { UTC_BUCKET_GROUP, UTC_BUCKET_SELECT, dayBucket, hourBucket, minuteBucket } from '../src/report/buckets.mjs';

test('report buckets keep UTC day/hour/minute aliases and values', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE events(ts_utc TEXT); INSERT INTO events VALUES ('2026-11-20T23:59:58.000Z')");
    const row = db.prepare(`SELECT ${UTC_BUCKET_SELECT} FROM events GROUP BY ${UTC_BUCKET_GROUP}`).get();
    assert.equal(row.utc_day, '2026-11-20');
    assert.equal(row.utc_hour, 23);
    assert.equal(row.utc_minute, 59);
    assert.equal(row.ts_utc, '2026-11-20T23:59:58.000Z');
    assert.equal(dayBucket('created_at'), 'substr(created_at, 1, 10)');
    assert.equal(hourBucket('created_at'), "CAST(strftime('%H', created_at) AS INTEGER)");
    assert.equal(minuteBucket('created_at'), "CAST(strftime('%M', created_at) AS INTEGER)");
    assert.throws(() => dayBucket('ts_utc); DROP TABLE events; --'), /invalid bucket column/);
  } finally {
    db.close();
  }
});
