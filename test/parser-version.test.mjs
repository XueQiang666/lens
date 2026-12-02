import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { needsParserUpgrade, nextUpgradeVersion } from '../src/adapters/base.mjs';
import { qoderCreditsAdapter } from '../src/adapters/qoder-credits.mjs';
import { zcodeAdapter } from '../src/adapters/zcode.mjs';
import { makeTempHome } from './helpers.mjs';

test('nextUpgradeVersion keeps the previous version until the upgrade completes', () => {
  assert.equal(nextUpgradeVersion(2, 3, true), 3);
  assert.equal(nextUpgradeVersion(2, 3, false), 2);
  assert.equal(nextUpgradeVersion(undefined, 3, false), 0, 'sources that made legacy cursors rescan use floor 0');
  assert.equal(nextUpgradeVersion(undefined, 3, false, 1), 1, 'sources that adopted the field at v1 keep their floor');
  assert.equal(nextUpgradeVersion(null, 3, false, 1), 1);
  assert.equal(nextUpgradeVersion(-1, 3, false, 1), 1, 'a nonsense previous version is not carried forward');
});

test('needsParserUpgrade only fires when the cursor is behind', () => {
  assert.equal(needsParserUpgrade(2, 3), true);
  assert.equal(needsParserUpgrade(3, 3), false);
  assert.equal(needsParserUpgrade(4, 3), false, 'a downgrade is not an upgrade');
  assert.equal(needsParserUpgrade(undefined, 3), true);
  assert.equal(needsParserUpgrade(undefined, 3, 3), false, 'adopting the field is not a parser change');
});

function createZcodeDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT);
    CREATE TABLE model_usage (
      id TEXT PRIMARY KEY, logical_request_id TEXT, attempt_index INTEGER, session_id TEXT,
      query_source TEXT, provider_id TEXT, model_id TEXT, status TEXT,
      completed_at INTEGER, duration_ms INTEGER, time_to_first_token_ms INTEGER, finish_reason TEXT,
      input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
      cache_creation_input_tokens INTEGER, cache_read_input_tokens INTEGER, computed_total_tokens INTEGER
    );
    INSERT INTO session VALUES ('sess1', 'proj_a', 'D:\\workspace\\a');
  `);
  db.prepare(`INSERT INTO model_usage (id, logical_request_id, attempt_index, session_id, query_source, provider_id, model_id, status, completed_at, duration_ms, time_to_first_token_ms, finish_reason, input_tokens, output_tokens, reasoning_tokens, cache_creation_input_tokens, cache_read_input_tokens, computed_total_tokens)
    VALUES ('u1','req1',0,'sess1','main_turn','account:test','GLM-5.3-Flash','completed',1000,1000,300,'stop',100,20,5,0,50,120)`).run();
  return db;
}

test('zcode re-reads the whole source when the parser version moves', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'source.sqlite');
    createZcodeDb(dbPath).close();

    const config = { dbPath };
    const discovery = await zcodeAdapter.discover(config);
    const first = await zcodeAdapter.readIncremental({}, config, discovery);
    assert.equal(first.events.length, 1);
    assert.equal(typeof first.cursor.parserVersion, 'number', 'every source records the version it parsed with');

    const stale = await zcodeAdapter.readIncremental(
      { ...first.cursor, parserVersion: first.cursor.parserVersion - 1 },
      config,
      discovery,
    );
    assert.equal(stale.rebuild, true, 'an older parser version must re-read the source instead of trusting the watermark');
    assert.equal(stale.events.length, 1);
    assert.equal(stale.cursor.parserVersion, first.cursor.parserVersion, 'a completed upgrade records the new version');
  } finally {
    cleanup();
  }
});

test('zcode adopts the version field without re-reading an existing cursor', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'source.sqlite');
    createZcodeDb(dbPath).close();

    const config = { dbPath };
    const discovery = await zcodeAdapter.discover(config);
    const first = await zcodeAdapter.readIncremental({}, config, discovery);

    // A cursor written before the field existed: same watermark, same identity.
    const legacy = { completedAtWatermark: first.cursor.completedAtWatermark, sourceIdentity: first.cursor.sourceIdentity };
    const again = await zcodeAdapter.readIncremental(legacy, config, discovery);
    assert.equal(again.rebuild, false, 'introducing the field is not a parser change');
    assert.equal(again.cursor.parserVersion, first.cursor.parserVersion, 'the version is recorded on the next write');
  } finally {
    cleanup();
  }
});

function createCreditsDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE chat_session_messages (
      message_id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT,
      created_at INTEGER, updated_at INTEGER, turn_credits REAL
    );
    CREATE TABLE chat_sessions (session_id TEXT PRIMARY KEY, cwd TEXT, model TEXT);
    INSERT INTO chat_sessions VALUES ('s1', 'D:\\workspace\\a', 'auto');
    INSERT INTO chat_session_messages VALUES ('m1', 's1', 't1', 1000, 1000, 1.5);
  `);
  return db;
}

test('qoder-credits re-reads the whole source when the parser version moves', async () => {
  const { dir, cleanup } = makeTempHome();
  try {
    const dbPath = join(dir, 'main.sqlite');
    createCreditsDb(dbPath).close();

    const config = { dbPath };
    const discovery = await qoderCreditsAdapter.discover(config);
    const first = await qoderCreditsAdapter.readIncremental({}, config, discovery);
    assert.equal(first.creditEvents.length, 1);
    assert.equal(typeof first.cursor.parserVersion, 'number', 'the version is a real field, not a literal written once');

    const stale = await qoderCreditsAdapter.readIncremental(
      { ...first.cursor, parserVersion: first.cursor.parserVersion - 1 },
      config,
      discovery,
    );
    assert.equal(stale.rebuild, true);
    assert.equal(stale.creditEvents.length, 1);
    assert.equal(stale.cursor.parserVersion, first.cursor.parserVersion);
  } finally {
    cleanup();
  }
});
