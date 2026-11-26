import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { defaultDoubaoWorkSessionsDir, doubaoworkAdapter } from '../src/adapters/doubaowork.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { buildExportMeta, buildReport } from '../src/report/engine.mjs';
import { ingestSource } from '../src/store/ingest.mjs';

const sourceRoot = process.env.LENS_DOUBAOWORK_SESSIONS ?? defaultDoubaoWorkSessionsDir();
if (!sourceRoot) throw new Error('DoubaoWork sessions directory is not configured');
const tempRoot = mkdtempSync(join(tmpdir(), 'lens-verify-doubaowork-'));
const snapshotRoot = join(tempRoot, 'snapshot');
const dbPath = join(tempRoot, 'lens.db');
const config = { timezone: 'Asia/Shanghai', sources: { doubaowork: { enabled: true, sessionsDir: snapshotRoot } } };
const sourceStats = new Map();
let db;

function walk(root) {
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.name === 'trajectory.jsonl' || entry.name === 'assignment.md') files.push(full);
  }
  return files;
}

function textOf(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(textOf).join('\n');
  if (typeof content !== 'object') return '';
  const parts = [];
  if (typeof content.text === 'string') parts.push(content.text);
  if (typeof content.thinking === 'string') parts.push(content.thinking);
  if (content.input !== undefined) parts.push(JSON.stringify(content.input));
  if (content.type === 'tool_result' && content.content !== undefined) parts.push(textOf(content.content));
  if (Array.isArray(content.content) && content.type !== 'tool_result') parts.push(textOf(content.content));
  return parts.join('\n');
}

function estimate(text) {
  let cjk = 0;
  let ascii = 0;
  for (const char of text) {
    if (/[⺀-⻿　-〿぀-ヿ㇀-ㇿ㐀-䶿一-鿿豈-﫿＀-￯가-힯]/.test(char)) cjk += 1;
    else ascii += 1;
  }
  return Math.max(Math.round(ascii / 4 + cjk / 1.6), text ? 1 : 0);
}

function expectedFor(file) {
  const aggregate = {
    records_total: 0, user_records: 0, assistant_records: 0, tool_records: 0,
    visible_user_tokens: 0, visible_assistant_output_tokens: 0, visible_tool_result_tokens: 0,
    visible_input_replay_tokens: 0, visible_total_replay_tokens: 0, context: 0,
  };
  const text = readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const record = JSON.parse(line);
    aggregate.records_total += 1;
    if (record.role === 'user' || record.role === 'tool') {
      const tokens = estimate(textOf(record.content));
      aggregate.context += tokens;
      if (record.role === 'user') {
        aggregate.user_records += 1;
        aggregate.visible_user_tokens += tokens;
      } else {
        aggregate.tool_records += 1;
        aggregate.visible_tool_result_tokens += tokens;
      }
    } else if (record.role === 'assistant') {
      const output = estimate(`${textOf(record.content)}\n${JSON.stringify(record.tool_calls ?? [])}`);
      aggregate.assistant_records += 1;
      aggregate.visible_input_replay_tokens += aggregate.context;
      aggregate.visible_assistant_output_tokens += output;
      aggregate.context += output;
    }
  }
  aggregate.visible_total_replay_tokens = aggregate.visible_input_replay_tokens + aggregate.visible_assistant_output_tokens;
  return aggregate;
}

function snapshotSource() {
  const files = walk(sourceRoot).filter((file) => file.endsWith('trajectory.jsonl'));
  assert.ok(files.length > 0, 'no DoubaoWork trajectories found');
  for (const file of files) {
    const stat = statSync(file);
    sourceStats.set(file, { size: stat.size, mtimeMs: stat.mtimeMs });
    const target = join(snapshotRoot, relative(sourceRoot, file));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
    const assignment = join(dirname(file), 'assignment.md');
    try {
      const assignmentTarget = join(snapshotRoot, relative(sourceRoot, assignment));
      mkdirSync(dirname(assignmentTarget), { recursive: true });
      copyFileSync(assignment, assignmentTarget);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return files;
}

function assertPrivate(value) {
  const serialized = JSON.stringify(value);
  assert.ok(!serialized.includes('doubao-verify-secret'), 'synthetic secret leaked');
  for (const key of ['content', 'tool_calls', 'arguments', 'prompt']) {
    assert.ok(!new RegExp(`"${key}"`).test(serialized), `private field leaked: ${key}`);
  }
}

try {
  const sourceFiles = snapshotSource();
  db = openDatabase(dbPath);
  const discovery = await doubaoworkAdapter.discover(config.sources.doubaowork);
  assert.equal(discovery.available, true);
  assert.equal(discovery.files.length, sourceFiles.length);

  const firstRead = await doubaoworkAdapter.readIncremental({}, config.sources.doubaowork, discovery);
  firstRead.guard.validate();
  assert.equal(firstRead.activity.length, sourceFiles.length);
  const startedBySession = new Map();
  for (const row of firstRead.activity) {
    const rel = row.raw_ref.replace(/:activity$/, '');
    const expected = expectedFor(join(snapshotRoot, rel));
    for (const [key, value] of Object.entries(expected)) {
      if (key === 'context') continue;
      assert.equal(row[key], value, `${rel} ${key}`);
    }
    if (startedBySession.has(row.session_id)) assert.equal(row.started_at, startedBySession.get(row.session_id), `${row.session_id} agents must share the main creation date`);
    else startedBySession.set(row.session_id, row.started_at);
  }

  const firstIngest = await ingestSource(db, doubaoworkAdapter, config.sources.doubaowork, { timezone: config.timezone });
  assert.equal(firstIngest.run.activityNew, sourceFiles.length);
  assert.equal(firstIngest.run.rowsBad, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM activity_session').get().c, sourceFiles.length);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM usage_event').get().c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM credit_event').get().c, 0);

  const secondIngest = await ingestSource(db, doubaoworkAdapter, config.sources.doubaowork, { timezone: config.timezone });
  assert.equal(secondIngest.run.activityNew, 0);
  assert.equal(secondIngest.run.activityUpdated, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM activity_session').get().c, sourceFiles.length);

  const sampleFile = discovery.files[0];
  const samplePath = join(snapshotRoot, sampleFile.relPath);
  const baselineRow = db.prepare('SELECT * FROM activity_session WHERE raw_ref = ?').get(`${sampleFile.relPath}:activity`);
  const line = JSON.stringify({ role: 'user', content: 'doubao-verify-secret' });
  const cut = Math.floor(line.length / 2);
  appendFileSync(samplePath, line.slice(0, cut), 'utf8');
  const halfIngest = await ingestSource(db, doubaoworkAdapter, config.sources.doubaowork, { timezone: config.timezone });
  assert.equal(halfIngest.run.activityUpdated, 1);
  assert.equal(db.prepare('SELECT records_total FROM activity_session WHERE raw_ref = ?').get(`${sampleFile.relPath}:activity`).records_total, baselineRow.records_total);
  const halfCursor = db.prepare("SELECT cursor_json FROM source_state WHERE source = 'doubaowork'").get().cursor_json;
  assert.ok(JSON.parse(halfCursor).files[sampleFile.relPath].partial > 0);
  assertPrivate(halfCursor);

  appendFileSync(samplePath, `${line.slice(cut)}\n`, 'utf8');
  const completedIngest = await ingestSource(db, doubaoworkAdapter, config.sources.doubaowork, { timezone: config.timezone });
  assert.equal(completedIngest.run.activityUpdated, 1);
  assert.equal(db.prepare('SELECT records_total FROM activity_session WHERE raw_ref = ?').get(`${sampleFile.relPath}:activity`).records_total, baselineRow.records_total + 1);

  writeFileSync(samplePath, `${JSON.stringify({ role: 'user', content: 'replacement' })}\n`, 'utf8');
  const rotatedIngest = await ingestSource(db, doubaoworkAdapter, config.sources.doubaowork, { timezone: config.timezone });
  assert.deepEqual(rotatedIngest.run.rotatedFiles, [sampleFile.relPath]);
  assert.equal(rotatedIngest.run.activityNew, 1);
  assert.equal(rotatedIngest.run.rowsRemoved, 1);
  assert.equal(db.prepare('SELECT records_total FROM activity_session WHERE raw_ref = ?').get(`${sampleFile.relPath}:activity`).records_total, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM activity_session').get().c, sourceFiles.length);

  const rebuilt = await ingestSource(db, doubaoworkAdapter, config.sources.doubaowork, { timezone: config.timezone, forceRebuild: true });
  assert.equal(rebuilt.run.rebuild, true);
  assert.equal(rebuilt.run.activityNew, sourceFiles.length);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM activity_session').get().c, sourceFiles.length);

  const cursor = db.prepare("SELECT cursor_json FROM source_state WHERE source = 'doubaowork'").get().cursor_json;
  const rows = db.prepare('SELECT * FROM activity_session').all();
  assertPrivate(cursor);
  assertPrivate(rows);

  const report = buildReport(db, { kind: 'activity', flags: { source: 'doubaowork', range: 'all' }, config });
  assert.equal(report.summary.sessions, sourceFiles.length);
  assert.equal(report.summary.records_total, rows.reduce((sum, row) => sum + row.records_total, 0));
  assert.equal(report.summary.visible_total_replay_tokens, rows.reduce((sum, row) => sum + row.visible_total_replay_tokens, 0));
  assert.equal(report.summary.tokenQuality, 'estimated');
  assert.equal(report.summary.calibrationStatus, 'uncalibrated');
  assert.ok(report.rows.every((row) => row.requests === undefined && row.credits === undefined));

  const meta = buildExportMeta(db, { kind: 'activity', flags: { source: 'doubaowork', range: 'all' }, config });
  assert.equal(meta.quality.estimated, sourceFiles.length);
  assert.deepEqual(meta.creditUnits, []);
  assert.match(meta.note, /非请求数\/积分\/账单/);
  const cost = buildReport(db, { kind: 'cost', flags: { source: 'doubaowork', range: 'all' }, config });
  assert.ok((cost.rows ?? []).every((row) => row.source !== 'doubaowork'));

  for (const [file, before] of sourceStats) {
    const after = statSync(file);
    assert.equal(after.size, before.size, `${file} size changed`);
    assert.equal(after.mtimeMs, before.mtimeMs, `${file} mtime changed`);
  }

  console.log(JSON.stringify({
    ok: true,
    files: sourceFiles.length,
    activityRows: rows.length,
    records: report.summary.records_total,
    assistantRecords: report.summary.assistant_records,
    visibleInputReplayTokens: report.summary.visible_input_replay_tokens,
    visibleOutputTokens: report.summary.visible_assistant_output_tokens,
    visibleTotalReplayTokens: report.summary.visible_total_replay_tokens,
    checks: ['independent-full-replay', 'session-creation-date', 'initial-ingest', 'idempotent', 'half-line', 'rotation', 'rebuild', 'privacy', 'report', 'export-meta', 'cost-exclusion', 'source-readonly'],
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: String(error?.stack ?? error) }, null, 2));
  process.exitCode = 1;
} finally {
  closeDatabase(db);
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
