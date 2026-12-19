// M58/M59: fact shards for cross-machine merge.
//
// A shard is not a second database format. It is the same schema, cut down to
// the tables that describe facts (events, dimensions, recap structure) plus a
// `shard_manifest` row that says who wrote it, when, and from which watermark.
// This keeps restore familiar and lets a shard be inspected with any SQLite
// tool, while refusing to carry machine-local state:
//
//   - `source_state`  cursors are file offsets of the machine that read them;
//   - `model_price` / `calibration` are caliber decisions that must be re-made
//     locally;
//   - `credit_account*` are credential-adjacent and never leave the machine.
//
// Import is additive and idempotent. Rows that arrive twice are counted as
// duplicates; a same-key row with different content is preserved in
// `merge_conflict` instead of overwriting anything.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { CURRENT_SCHEMA_VERSION } from '../db/migrations.mjs';
import { closeDatabase, openDatabase } from '../db/index.mjs';

export const SHARD_TABLES = [
  'usage_event',
  'credit_event',
  'activity_session',
  'session',
  'project',
  'recap_session',
  'recap_day',
  'recap_todo',
  'recap_todo_state',
  'recap_todo_audit',
  'schema_version',
  'shard_manifest',
];

// Tables a shard must not carry rows in. They hold per-machine state, caliber
// choices, or credential-adjacent records; a shard that contains them is
// reported and those rows are ignored, never merged.
export const SHARD_FORBIDDEN = [
  'source_state',
  'ingest_run',
  'model_price',
  'calibration',
  'alert',
  'credit_account',
  'account_sync_state',
  'account_audit',
  'migration_backup_dsh_ttft',
];

const EVENT_TABLES = new Set(['usage_event', 'credit_event', 'activity_session']);
// Event tables are the additive facts, but they are keyed differently:
// usage/credit rows are identified by (source, event_id), activity rows by the
// session key (source, session_id, agent_id).
const EVENT_KEYS = {
  usage_event: ['source', 'event_id'],
  credit_event: ['source', 'event_id'],
  activity_session: ['source', 'session_id', 'agent_id'],
};
const CONFLICT_FIELDS = {
  usage_event: ['ts_utc', 'session_id', 'turn_id', 'model_display', 'input_tokens', 'output_tokens', 'total_tokens', 'credits', 'credits_excluded'],
  credit_event: ['ts_utc', 'session_id', 'turn_id', 'credits', 'credit_unit'],
  activity_session: ['started_at', 'records_total', 'visible_total_replay_tokens', 'raw_ref'],
};

export class ShardError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

function quoteIdent(value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new ShardError('shard_bad_ident', `unsafe identifier: ${value}`);
  return `"${value}"`;
}

function sqlString(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function sha256File(path) {
  const fd = openSync(path, 'r');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function tableExists(db, schema, table) {
  const master = schema === 'main' ? 'sqlite_master' : `${schema}.sqlite_master`;
  return Boolean(db.prepare(`SELECT 1 FROM ${master} WHERE type='table' AND name=?`).get(table));
}

function tableColumns(db, schema, table) {
  return db.prepare(`PRAGMA ${schema}.table_info(${quoteIdent(table)})`).all().map((row) => row.name);
}

function countRows(db, schema, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${schema}.${quoteIdent(table)}`).get().n);
}

// Content digest: the same facts in the same order must hash the same on every
// export. The file's own sha256 still differs between runs (SQLite stamps its
// header), so distribution integrity uses the file hash while "same data"
// claims use this digest.
export const CONTENT_TABLES = [
  'usage_event',
  'credit_event',
  'activity_session',
  'session',
  'project',
  'recap_session',
  'recap_day',
  'recap_todo',
  'recap_todo_state',
  'recap_todo_audit',
];

function contentDigest(db) {
  const hash = createHash('sha256');
  for (const table of CONTENT_TABLES) {
    if (!tableExists(db, 'main', table)) continue;
    hash.update(`#${table}\n`);
    for (const row of db.prepare(`SELECT * FROM ${quoteIdent(table)} ORDER BY rowid`).all()) {
      const ordered = Object.keys(row).sort().map((key) => [key, row[key]]);
      hash.update(`${JSON.stringify(ordered)}\n`);
    }
  }
  return hash.digest('hex');
}

function readManifest(shard) {
  if (!tableExists(shard, 'main', 'shard_manifest')) throw new ShardError('shard_manifest_missing', 'shard has no shard_manifest table');
  const row = shard.prepare('SELECT * FROM shard_manifest LIMIT 1').get();
  if (!row) throw new ShardError('shard_manifest_missing', 'shard manifest is empty');
  return row;
}

function readExportedState(db, deviceId) {
  const row = db.prepare('SELECT value_json FROM merge_state WHERE key = ?').get(`export:${deviceId}`);
  if (!row?.value_json) return null;
  try {
    return JSON.parse(row.value_json);
  } catch {
    return null;
  }
}

export function readMergeStates(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return db.prepare('SELECT key, value_json, updated_at FROM merge_state ORDER BY key').all().map((row) => {
      let value = null;
      try { value = row.value_json ? JSON.parse(row.value_json) : null; } catch { value = null; }
      return { key: row.key, value, updatedAt: row.updated_at };
    });
  } finally {
    db.close();
  }
}

// Recording the export watermark only after the encrypted shard reached the
// remote: a crash or push failure before that leaves the rows eligible for the
// next export, so peers see duplicates (deduped on import) instead of a hole.
export function commitExportWatermark({ dbPath, deviceId, exportedAt, watermarkUsageId } = {}) {
  if (!dbPath || !existsSync(dbPath)) throw new ShardError('shard_db_missing', `database not found: ${dbPath}`);
  if (!deviceId || deviceId === 'local') throw new ShardError('shard_device_required', 'export watermark requires a concrete device id');
  const writer = new DatabaseSync(dbPath);
  try {
    writer.exec('PRAGMA busy_timeout = 5000');
    writer.prepare(
      `INSERT INTO merge_state (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(`export:${deviceId}`, JSON.stringify({ exported_at: exportedAt, watermark_usage_id: watermarkUsageId }), exportedAt);
  } finally {
    writer.close();
  }
  return { ok: true, deviceId, exportedAt, watermarkUsageId };
}

// Export = consistent copy, then prune to the fact tables and apply the
// watermark. Reusing VACUUM INTO means the shard is produced by SQLite itself:
// no partial rows, no WAL replay surprises.
export function exportShard({
  dbPath,
  outPath,
  deviceId,
  deviceName = null,
  since = 'auto',
  commitWatermark = true,
  now = () => new Date(),
} = {}) {
  if (!dbPath || !existsSync(dbPath)) throw new ShardError('shard_db_missing', `database not found: ${dbPath}`);
  if (!outPath) throw new ShardError('shard_out_required', 'export requires an output path');
  if (!deviceId || deviceId === 'local') throw new ShardError('shard_device_required', 'export requires a concrete device id');
  if (existsSync(outPath)) throw new ShardError('shard_exists', `refusing to overwrite existing shard: ${outPath}`);

  const exportedAt = now().toISOString();
  const source = new DatabaseSync(dbPath);
  source.exec('PRAGMA busy_timeout = 5000');
  let previous = null;
  let watermarkId = null;
  try {
    previous = since === 'full' ? null : readExportedState(source, deviceId);
    watermarkId = Number(source.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM usage_event').get().n);
    source.exec(`VACUUM INTO ${sqlString(outPath)}`);
  } finally {
    source.close();
  }
  if (!existsSync(outPath)) throw new ShardError('shard_export_failed', 'VACUUM INTO produced no file');

  const shard = new DatabaseSync(outPath);
  const counts = {};
  let contentSha256 = null;
  try {
    shard.exec('PRAGMA busy_timeout = 5000');
    const tables = shard.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
    for (const table of tables) {
      if (SHARD_TABLES.includes(table)) continue;
      shard.prepare(`DELETE FROM ${quoteIdent(table)}`).run();
    }

    const sinceAt = previous?.exported_at ?? null;
    for (const table of EVENT_TABLES) {
      shard.prepare(`DELETE FROM ${quoteIdent(table)} WHERE device_id <> 'local'`).run();
      if (sinceAt) shard.prepare(`DELETE FROM ${quoteIdent(table)} WHERE ingested_at <= ?`).run(sinceAt);
      shard.prepare(`UPDATE ${quoteIdent(table)} SET device_id = ? WHERE device_id = 'local'`).run(deviceId);
      counts[table] = countRows(shard, 'main', table);
    }
    for (const table of ['session', 'project', 'recap_session', 'recap_day', 'recap_todo', 'recap_todo_state', 'recap_todo_audit']) {
      if (tableExists(shard, 'main', table)) counts[table] = countRows(shard, 'main', table);
    }

    shard.exec(`DROP TABLE IF EXISTS shard_manifest;
      CREATE TABLE shard_manifest (
        device_id TEXT NOT NULL,
        device_name TEXT,
        exported_at TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        since_at TEXT,
        watermark_usage_id INTEGER,
        content_sha256 TEXT,
        counts_json TEXT NOT NULL
      );`);
    const contentSha256Computed = contentDigest(shard);
    contentSha256 = contentSha256Computed;
    shard.prepare(
      `INSERT INTO shard_manifest (device_id, device_name, exported_at, schema_version, since_at, watermark_usage_id, content_sha256, counts_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(deviceId, deviceName, exportedAt, CURRENT_SCHEMA_VERSION, sinceAt, watermarkId, contentSha256Computed, JSON.stringify(counts));

    const integrity = shard.prepare('PRAGMA integrity_check').get()?.integrity_check;
    if (integrity !== 'ok') throw new ShardError('shard_integrity_failed', `integrity_check: ${integrity}`);
  } finally {
    shard.close();
  }

  // Record the watermark last: a crash between writing the shard and this row
  // only re-exports rows, which the peer dedupes. Callers that push the shard
  // somewhere can pass commitWatermark:false and call commitExportWatermark
  // only once the shard is safely stored.
  if (commitWatermark) {
    commitExportWatermark({ dbPath, deviceId, exportedAt, watermarkUsageId: watermarkId });
  }

  return {
    ok: true,
    outPath,
    deviceId,
    exportedAt,
    sinceAt: previous?.exported_at ?? null,
    watermarkUsageId: watermarkId,
    watermarkCommitted: commitWatermark,
    counts,
    bytes: statSync(outPath).size,
    sha256: sha256File(outPath),
    contentSha256,
  };
}

export function inspectShard(shardPath) {
  if (!existsSync(shardPath)) throw new ShardError('shard_missing', `shard not found: ${shardPath}`);
  const shard = new DatabaseSync(shardPath, { readOnly: true });
  try {
    const manifest = readManifest(shard);
    const version = Number(shard.prepare('SELECT MAX(version) AS v FROM schema_version').get()?.v ?? 0);
    const counts = {};
    for (const table of SHARD_TABLES) {
      if (table === 'shard_manifest' || table === 'schema_version') continue;
      if (tableExists(shard, 'main', table)) counts[table] = countRows(shard, 'main', table);
    }
    return { ok: true, shardPath, manifest, schemaVersion: version, counts };
  } finally {
    shard.close();
  }
}

function chooseColumns(shardColumns, targetColumns) {
  return shardColumns.filter((column) => targetColumns.includes(column));
}

function sameConflictFields(shardRow, targetRow, table) {
  for (const field of CONFLICT_FIELDS[table] ?? []) {
    if (JSON.stringify(shardRow[field] ?? null) !== JSON.stringify(targetRow[field] ?? null)) return false;
  }
  return true;
}

function mergeEvents(db, table, report, detectedAt) {
  const shardColumns = tableColumns(db, 'shard', table);
  const targetColumns = tableColumns(db, 'main', table);
  // `id` is the target's own autoincrement key: copying the origin's ids would
  // collide with local rows and make INSERT OR IGNORE silently drop peer events.
  const columns = chooseColumns(shardColumns, targetColumns).filter((column) => column !== 'id');
  const keys = EVENT_KEYS[table];
  if (!keys || !keys.every((column) => columns.includes(column))) {
    throw new ShardError('shard_schema_mismatch', `${table} lacks its merge key (${keys?.join(', ') ?? 'unknown'})`);
  }
  const rows = db.prepare(`SELECT ${columns.map(quoteIdent).join(', ')} FROM shard.${quoteIdent(table)}`).all();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
  );
  const find = db.prepare(
    `SELECT ${columns.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)} WHERE ${keys.map((column) => `${quoteIdent(column)} = ?`).join(' AND ')}`,
  );
  const conflictInsert = db.prepare(
    `INSERT OR IGNORE INTO merge_conflict (device_id, source, event_id, table_name, reason, payload_json, detected_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) {
    const existing = find.get(...keys.map((column) => row[column]));
    if (!existing) {
      const result = insert.run(...columns.map((column) => row[column]));
      if (result.changes > 0) report[table].inserted += 1;
      else report[table].duplicates += 1;
      continue;
    }
    if (sameConflictFields(row, existing, table)) {
      report[table].duplicates += 1;
      continue;
    }
    const key = keys.map((column) => String(row[column] ?? '')).join('|');
    conflictInsert.run(row.device_id ?? 'unknown', row.source, key, table, 'content differs from local row', JSON.stringify(row), detectedAt);
    report[table].conflicts += 1;
  }
}

function mergeSession(db, report) {
  const rows = db.prepare('SELECT * FROM shard.session').all();
  const upsert = db.prepare(
    `INSERT INTO session (source, session_id, project_key, project_path, title, agent_role, started_at, updated_at, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source, session_id) DO UPDATE SET
       project_key = COALESCE(excluded.project_key, session.project_key),
       project_path = COALESCE(excluded.project_path, session.project_path),
       title = COALESCE(excluded.title, session.title),
       agent_role = COALESCE(excluded.agent_role, session.agent_role),
       started_at = CASE WHEN session.started_at IS NULL OR excluded.started_at < session.started_at THEN excluded.started_at ELSE session.started_at END,
       updated_at = CASE WHEN excluded.updated_at > session.updated_at THEN excluded.updated_at ELSE session.updated_at END`,
  );
  for (const row of rows) {
    upsert.run(row.source, row.session_id, row.project_key, row.project_path, row.title, row.agent_role, row.started_at, row.updated_at, row.meta_json);
    report.session.inserted += 1;
  }
}

function mergeAliases(existing, incoming) {
  const parse = (value) => {
    if (!value) return [];
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  const merged = [...new Set([...parse(existing), ...parse(incoming)])];
  return merged.length ? JSON.stringify(merged) : null;
}

function mergeProject(db, report) {
  const rows = db.prepare('SELECT * FROM shard.project').all();
  const find = db.prepare('SELECT aliases_json FROM project WHERE key = ?');
  const upsert = db.prepare(
    `INSERT INTO project (key, path, display_name, aliases_json) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       path = COALESCE(excluded.path, project.path),
       display_name = COALESCE(excluded.display_name, project.display_name),
       aliases_json = excluded.aliases_json`,
  );
  for (const row of rows) {
    const existing = find.get(row.key);
    upsert.run(row.key, row.path, row.display_name, mergeAliases(existing?.aliases_json, row.aliases_json));
    report.project.inserted += 1;
  }
}

function mergeRecapSession(db, report) {
  const rows = db.prepare('SELECT * FROM shard.recap_session').all();
  const upsert = db.prepare(
    `INSERT INTO recap_session (source, session_id, project_key, project_path, model, subagent, first_ts, last_ts, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source, session_id) DO UPDATE SET
       project_key = COALESCE(excluded.project_key, recap_session.project_key),
       project_path = COALESCE(excluded.project_path, recap_session.project_path),
       model = COALESCE(excluded.model, recap_session.model),
       subagent = MAX(recap_session.subagent, excluded.subagent),
       first_ts = CASE WHEN recap_session.first_ts IS NULL OR excluded.first_ts < recap_session.first_ts THEN excluded.first_ts ELSE recap_session.first_ts END,
       last_ts = CASE WHEN excluded.last_ts > recap_session.last_ts THEN excluded.last_ts ELSE recap_session.last_ts END`,
  );
  for (const row of rows) {
    upsert.run(row.source, row.session_id, row.project_key, row.project_path, row.model, row.subagent, row.first_ts, row.last_ts, row.meta_json);
    report.recap_session.inserted += 1;
  }
}

function mergeRecapDay(db, report) {
  const rows = db.prepare('SELECT * FROM shard.recap_day').all();
  const upsert = db.prepare(
    `INSERT INTO recap_day (source, session_id, day_key, project_key, messages, tools, tool_json, files_json, first_ts, last_ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(source, session_id, day_key) DO UPDATE SET
       project_key = COALESCE(excluded.project_key, recap_day.project_key),
       messages = MAX(recap_day.messages, excluded.messages),
       tools = MAX(recap_day.tools, excluded.tools),
       tool_json = COALESCE(excluded.tool_json, recap_day.tool_json),
       files_json = COALESCE(excluded.files_json, recap_day.files_json),
       first_ts = CASE WHEN recap_day.first_ts IS NULL OR excluded.first_ts < recap_day.first_ts THEN excluded.first_ts ELSE recap_day.first_ts END,
       last_ts = CASE WHEN excluded.last_ts > recap_day.last_ts THEN excluded.last_ts ELSE recap_day.last_ts END`,
  );
  for (const row of rows) {
    upsert.run(row.source, row.session_id, row.day_key, row.project_key, row.messages, row.tools, row.tool_json, row.files_json, row.first_ts, row.last_ts);
    report.recap_day.inserted += 1;
  }
}

function mergeRecapTodo(db, report) {
  const rows = db.prepare('SELECT * FROM shard.recap_todo').all();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO recap_todo (source, session_id, ts_utc, project_key, quote, text_hash, todo_key)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) {
    const result = insert.run(row.source, row.session_id, row.ts_utc, row.project_key, row.quote, row.text_hash, row.todo_key);
    if (result.changes > 0) report.recap_todo.inserted += 1;
    else report.recap_todo.duplicates += 1;
  }
}

function mergeTodoState(db, report) {
  const rows = db.prepare('SELECT * FROM shard.recap_todo_state').all();
  const find = db.prepare('SELECT version, updated_at FROM recap_todo_state WHERE todo_key = ?');
  const insert = db.prepare(
    `INSERT INTO recap_todo_state (todo_key, status, previous_status, version, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const update = db.prepare(
    `UPDATE recap_todo_state SET status = ?, previous_status = ?, version = ?, updated_at = ?, updated_by = ? WHERE todo_key = ?`,
  );
  for (const row of rows) {
    const existing = find.get(row.todo_key);
    if (!existing) {
      insert.run(row.todo_key, row.status, row.previous_status, row.version, row.updated_at, row.updated_by);
      report.recap_todo_state.inserted += 1;
      continue;
    }
    // LWW on (version, updated_at): the state machine already bumps version on
    // every transition, so a higher version is the newer fact regardless of
    // clock skew.
    const newer = row.version > existing.version
      || (row.version === existing.version && String(row.updated_at) > String(existing.updated_at));
    if (newer) {
      update.run(row.status, row.previous_status, row.version, row.updated_at, row.updated_by, row.todo_key);
      report.recap_todo_state.updated += 1;
    } else if (row.version === existing.version) {
      report.recap_todo_state.duplicates += 1;
    } else {
      report.recap_todo_state.skipped += 1;
    }
  }
}

function mergeTodoAudit(db, report) {
  const rows = db.prepare('SELECT * FROM shard.recap_todo_audit').all();
  const find = db.prepare(
    `SELECT 1 FROM recap_todo_audit
      WHERE todo_key = ? AND from_status = ? AND to_status = ? AND action = ? AND operator = ? AND created_at = ?`,
  );
  const insert = db.prepare(
    `INSERT INTO recap_todo_audit (todo_key, from_status, to_status, action, operator, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) {
    if (find.get(row.todo_key, row.from_status, row.to_status, row.action, row.operator, row.created_at)) {
      report.recap_todo_audit.duplicates += 1;
      continue;
    }
    insert.run(row.todo_key, row.from_status, row.to_status, row.action, row.operator, row.note, row.created_at);
    report.recap_todo_audit.inserted += 1;
  }
}

function emptyReport() {
  const report = {};
  for (const table of SHARD_TABLES) {
    if (table === 'schema_version' || table === 'shard_manifest') continue;
    report[table] = { inserted: 0, duplicates: 0, conflicts: 0, updated: 0, skipped: 0 };
  }
  return report;
}

export function importShard({ dbPath, shardPath, dryRun = false, now = () => new Date() } = {}) {
  if (!dbPath || !existsSync(dbPath)) throw new ShardError('shard_db_missing', `database not found: ${dbPath}`);
  if (!shardPath || !existsSync(shardPath)) throw new ShardError('shard_missing', `shard not found: ${shardPath}`);

  const peek = new DatabaseSync(shardPath, { readOnly: true });
  let manifest;
  let shardVersion;
  try {
    manifest = readManifest(peek);
    shardVersion = Number(peek.prepare('SELECT MAX(version) AS v FROM schema_version').get()?.v ?? 0);
    if (shardVersion > CURRENT_SCHEMA_VERSION) {
      throw new ShardError('shard_schema_newer', `shard schema v${shardVersion} is newer than v${CURRENT_SCHEMA_VERSION}`);
    }
  } finally {
    peek.close();
  }

  const db = openDatabase(dbPath);
  const report = emptyReport();
  const detectedAt = now().toISOString();
  const forbidden = {};
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(`ATTACH DATABASE ${sqlString(shardPath)} AS shard`);
    for (const table of SHARD_FORBIDDEN) {
      if (tableExists(db, 'main', table) && tableExists(db, 'shard', table)) {
        const rows = countRows(db, 'shard', table);
        if (rows > 0) forbidden[table] = rows;
      }
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      // Credits first: the usage triggers reconcile credits/credits_excluded,
      // and the origin machine's order is the same.
      mergeEvents(db, 'credit_event', report, detectedAt);
      mergeEvents(db, 'usage_event', report, detectedAt);
      mergeEvents(db, 'activity_session', report, detectedAt);
      mergeSession(db, report);
      mergeProject(db, report);
      mergeRecapSession(db, report);
      mergeRecapDay(db, report);
      mergeRecapTodo(db, report);
      mergeTodoState(db, report);
      mergeTodoAudit(db, report);
      db.prepare(
        `INSERT INTO merge_state (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(
        `import:${manifest.device_id}`,
        JSON.stringify({ imported_at: detectedAt, shard_exported_at: manifest.exported_at, schema_version: shardVersion, report }),
        detectedAt,
      );
      if (dryRun) db.exec('ROLLBACK');
      else db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    try { db.exec('DETACH DATABASE shard'); } catch { /* already detached */ }
    closeDatabase(db);
  }

  return {
    ok: true,
    dryRun,
    manifest: {
      device_id: manifest.device_id,
      device_name: manifest.device_name,
      exported_at: manifest.exported_at,
      schema_version: shardVersion,
    },
    report,
    forbidden,
  };
}