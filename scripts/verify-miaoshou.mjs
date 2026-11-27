#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const results = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function cli(args, env, { allowFailure = false } = {}) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  if (result.status !== 0 && !allowFailure) throw new Error(`cli ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  const parsed = JSON.parse(result.stdout.trim() || result.stderr.trim());
  return parsed;
}

function projectKey(value) {
  if (!value) return null;
  const trimmed = value.replace(/[\\/]+$/, '');
  return trimmed ? trimmed.replace(/\\/g, '-').replace(/\//g, '-').replace(/:/g, '-') : null;
}

function scanSource(rootDir) {
  const rows = new Map();
  const files = [];
  let formulaChecked = 0;
  let formulaMatches = 0;
  if (!fs.existsSync(rootDir)) return { rows, files, formulaChecked, formulaMatches };
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isFile() || !/^conversation-.*\.db$/i.test(entry.name)) continue;
    const file = join(rootDir, entry.name);
    files.push(file);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const workspaces = new Map();
      const hasWorkspaces = db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name = ?").get('table', 'client_v3_dir_workspaces');
      if (hasWorkspaces) {
        for (const row of db.prepare('SELECT native_id, body FROM client_v3_dir_workspaces').all()) {
          try {
            const cwd = JSON.parse(row.body)?.value?.cwd;
            if (cwd) workspaces.set(row.native_id, cwd);
          } catch {
            // Ignore malformed directory entries.
          }
        }
      }
      const conversations = new Map(db.prepare('SELECT conversation_id, workspace_id, parent_conversation_id FROM chat_conversations').all().map((row) => [row.conversation_id, row]));
      const messages = db.prepare("SELECT conversation_id, seq, message_id, payload FROM chat_messages WHERE payload LIKE '%conversation.model_request.completed%'").all();
      for (const message of messages) {
        let payload;
        try {
          payload = JSON.parse(message.payload);
        } catch {
          continue;
        }
        const events = (payload.blocks ?? []).flatMap((block) => block.value?.v2ModelEvents?.events ?? []);
        const starts = new Map(events.filter((event) => event.eventType === 'conversation.model_request.started').map((event) => [event.eventId, event]));
        for (const event of events) {
          if (event.eventType !== 'conversation.model_request.completed') continue;
          const data = event.payload ?? {};
          const usage = data.model_usage ?? {};
          const input = Number(usage.input_tokens);
          const output = Number(usage.output_tokens);
          const cacheRead = Number(usage.cache_read_input_tokens) || 0;
          const cacheWrite = Number(usage.cache_creation_input_tokens) || 0;
          if (!Number.isFinite(input) || !Number.isFinite(output)) continue;
          const currentContext = Number(data.context_window?.current_context_tokens);
          if (Number.isFinite(currentContext)) {
            formulaChecked += 1;
            if (input + output + cacheRead + cacheWrite === currentContext) formulaMatches += 1;
          }
          const conversation = conversations.get(message.conversation_id);
          const cwd = workspaces.get(conversation?.workspace_id) ?? null;
          const startAt = Number(starts.get(data.model_request_start_id)?.occurredAt);
          const endAt = Number(event.occurredAt);
          rows.set(event.eventId, {
            input: input + cacheRead + cacheWrite,
            output,
            cacheRead,
            cacheWrite,
            model: data.model ?? null,
            provider: data.provider ?? 'meituan',
            sessionId: message.conversation_id,
            projectKey: projectKey(cwd),
            agentRole: conversation?.parent_conversation_id ? 'subagent' : 'main',
            timestamp: new Date(endAt).toISOString(),
            duration: Number.isFinite(startAt) && endAt >= startAt ? endAt - startAt : null,
            status: data.is_error === true ? 'error' : 'completed',
          });
        }
      }
    } finally {
      db.close();
    }
  }
  return { rows, files, formulaChecked, formulaMatches };
}

function createFixture(dbPath, { cwd = 'D:\\workspace\\lens' } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE chat_conversations (conversation_id TEXT PRIMARY KEY, workspace_id TEXT, parent_conversation_id TEXT);
      CREATE TABLE chat_messages (conversation_id TEXT, seq INTEGER, message_id TEXT, updated_at_ms INTEGER, payload TEXT, PRIMARY KEY (conversation_id, seq));
      CREATE TABLE client_v3_dir_workspaces (native_id TEXT PRIMARY KEY, body TEXT);
    `);
    db.prepare('INSERT INTO chat_conversations VALUES (?, ?, ?)').run('conv-fixture', 'workspace-fixture', null);
    db.prepare('INSERT INTO client_v3_dir_workspaces VALUES (?, ?)').run('workspace-fixture', JSON.stringify({ value: { cwd } }));
  } finally {
    db.close();
  }
}

function fixturePayload({ id = 'msg-fixture', eventId = 'sevt-fixture', startId = 'sevt-fixture-start', completed = true, marker = 'miaoshou-verify-secret' } = {}) {
  const events = [{
    eventId: startId,
    eventType: 'conversation.model_request.started',
    occurredAt: 1795524214403,
    payload: { conversationId: 'conv-fixture', messageId: id, model: 'LongCat-2.5-CatPaw' },
  }];
  if (completed) events.push({
    eventId,
    eventType: 'conversation.model_request.completed',
    occurredAt: 1795524230073,
    payload: {
      conversationId: 'conv-fixture',
      messageId: id,
      model: 'LongCat-2.5-CatPaw',
      model_request_start_id: startId,
      is_error: false,
      model_usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 },
      context_window: { current_context_tokens: 210 },
    },
  });
  return JSON.stringify({ id, role: 'assistant', blocks: [{ value: { v2ModelEvents: { events }, content: [{ type: 'text', text: marker }] } }] });
}

function putFixture(dbPath, { seq = 1, id = 'msg-fixture', updatedAt = 1795524230073, completed = true, eventId = 'sevt-fixture', startId = 'sevt-fixture-start' } = {}) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(`INSERT INTO chat_messages VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id, seq) DO UPDATE SET message_id=excluded.message_id, updated_at_ms=excluded.updated_at_ms, payload=excluded.payload`)
      .run('conv-fixture', seq, id, updatedAt, fixturePayload({ id, eventId, startId, completed }));
  } finally {
    db.close();
  }
}

const sourceDir = process.platform === 'win32' && process.env.APPDATA
  ? join(process.env.APPDATA, 'catpaw-moon', 'conversation-appserver-v3')
  : null;
let liveSummary = null;
if (!sourceDir || !fs.existsSync(sourceDir)) {
  check('MS-1 live Miaoshou databases are discovered and ingested', false, { sourceDir, error: 'source directory not found' });
} else {
  const home = mkdtempSync(join(tmpdir(), 'lens-verify-miaoshou-live-'));
  const dbPath = join(home, 'lens.db');
  const configPath = join(home, 'lens.config.json');
  try {
    writeFileSync(configPath, JSON.stringify({ sources: { miaoshou: { enabled: true, dbDir: sourceDir } } }), 'utf8');
    const before = scanSource(sourceDir);
    const mtimes = new Map(before.files.map((file) => [file, statSync(file).mtimeMs]));
    cli(['init', '--json', '--db', dbPath, '--config', configPath], { LENS_HOME: home });
    const first = cli(['ingest', '--source', 'miaoshou', '--json', '--db', dbPath, '--config', configPath], { LENS_HOME: home });
    const middle = scanSource(sourceDir);
    cli(['ingest', '--source', 'miaoshou', '--json', '--db', dbPath, '--config', configPath], { LENS_HOME: home });
    const lens = openDatabase(dbPath);
    let actual;
    try {
      actual = lens.prepare(`SELECT event_id, session_id, project_key, agent_role, model_raw, provider, input_tokens,
        cache_read_tokens, cache_write_tokens, output_tokens, total_tokens, duration_ms, timing_quality, status, ts_utc
        FROM usage_event WHERE source='miaoshou'`).all();
    } finally {
      closeDatabase(lens);
    }
    const after = scanSource(sourceDir);
    const expected = new Map([...before.rows, ...middle.rows, ...after.rows]);
    const mismatches = [];
    for (const row of actual) {
      const source = expected.get(row.event_id);
      if (!source) {
        mismatches.push({ id: row.event_id, reason: 'not in source' });
        continue;
      }
      if (row.input_tokens !== source.input || row.output_tokens !== source.output
        || row.cache_read_tokens !== source.cacheRead || row.cache_write_tokens !== source.cacheWrite
        || row.total_tokens !== source.input + source.output || row.model_raw !== source.model
        || row.provider !== source.provider || row.session_id !== source.sessionId
        || row.project_key !== source.projectKey || row.agent_role !== source.agentRole
        || row.duration_ms !== source.duration || row.timing_quality !== (source.duration === null ? 'unknown' : 'exact')
        || row.status !== source.status || row.ts_utc !== source.timestamp) {
        mismatches.push({ id: row.event_id, db: row, expected: source });
      }
    }
    const missingBaseline = [...before.rows.keys()].filter((id) => !actual.some((row) => row.event_id === id));
    const changed = [...mtimes].filter(([file, mtime]) => !fs.existsSync(file) || statSync(file).mtimeMs !== mtime).map(([file]) => file);
    liveSummary = { databases: after.files.length, requests: actual.length, formulaChecked: after.formulaChecked, formulaMatches: after.formulaMatches };
    check('MS-1 live Miaoshou databases are discovered and ingested', first.runs[0].filesScanned > 0 && actual.length > 0, {
      databasesScanned: first.runs[0].filesScanned,
      rowsNew: first.totals.rowsNew,
      rows: actual.length,
    });
    const frozenDir = join(home, 'frozen-source');
    mkdirSync(frozenDir, { recursive: true });
    for (const file of before.files) {
      const target = join(frozenDir, file.split(/[\\/]/).pop());
      const sourceDb = new DatabaseSync(file, { readOnly: true });
      try {
        sourceDb.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
      } finally {
        sourceDb.close();
      }
    }
    const frozenConfig = join(home, 'frozen-config.json');
    const frozenDbPath = join(home, 'frozen-lens.db');
    writeFileSync(frozenConfig, JSON.stringify({ sources: { miaoshou: { enabled: true, dbDir: frozenDir } } }), 'utf8');
    cli(['init', '--json', '--db', frozenDbPath, '--config', frozenConfig], { LENS_HOME: home });
    const frozenFirst = cli(['ingest', '--source', 'miaoshou', '--json', '--db', frozenDbPath, '--config', frozenConfig], { LENS_HOME: home });
    const frozenSecond = cli(['ingest', '--source', 'miaoshou', '--json', '--db', frozenDbPath, '--config', frozenConfig], { LENS_HOME: home });
    const frozenLens = openDatabase(frozenDbPath, { readOnly: true });
    let frozenRows = 0;
    try {
      frozenRows = frozenLens.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE source='miaoshou'").get().n;
    } finally {
      closeDatabase(frozenLens);
    }
    check('MS-1b frozen real-source ingest is idempotent', frozenFirst.totals.rowsNew > 0
      && frozenSecond.totals.rowsNew === 0 && frozenRows === frozenFirst.totals.rowsNew, {
      firstNew: frozenFirst.totals.rowsNew,
      secondNew: frozenSecond.totals.rowsNew,
      secondDup: frozenSecond.totals.rowsDup,
      frozenRows,
    });
    check('MS-2 every stored request matches independent source replay', mismatches.length === 0 && missingBaseline.length === 0, {
      expected: expected.size,
      actual: actual.length,
      mismatches: mismatches.slice(0, 3),
      missingBaseline: missingBaseline.slice(0, 3),
    });
    check('MS-3 source context-window formula holds', after.formulaChecked > 0 && after.formulaChecked === after.formulaMatches, {
      checked: after.formulaChecked,
      matches: after.formulaMatches,
    });
    check('MS-4 recorded tokens, cache subsets and exact durations are preserved', actual.every((row) => row.total_tokens === row.input_tokens + row.output_tokens
      && row.cache_read_tokens + row.cache_write_tokens <= row.input_tokens
      && row.timing_quality === 'exact' && row.duration_ms !== null), { rows: actual.length });
    check('MS-5 source database mtimes stay unchanged', changed.length === 0, { changed });
  } catch (error) {
    check('MS-1 live Miaoshou databases are discovered and ingested', false, { error: String(error?.message ?? error), sourceDir });
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const home = mkdtempSync(join(tmpdir(), 'lens-verify-miaoshou-play-'));
try {
  const sourceDir = join(home, 'sources');
  const firstDb = join(sourceDir, 'conversation-first.db');
  const secondDb = join(sourceDir, 'conversation-second.db');
  mkdirSync(sourceDir, { recursive: true });
  createFixture(firstDb);
  putFixture(firstDb, { completed: false, updatedAt: 1795524214403 });
  const dbPath = join(home, 'lens.db');
  const configPath = join(home, 'lens.config.json');
  writeFileSync(configPath, JSON.stringify({ sources: { miaoshou: { enabled: true, dbDir: sourceDir } } }), 'utf8');
  const args = ['ingest', '--source', 'miaoshou', '--json', '--db', dbPath, '--config', configPath];
  const env = { LENS_HOME: home };

  const started = cli(args, env);
  putFixture(firstDb);
  const completed = cli(args, env);
  let lens = openDatabase(dbPath);
  let row = lens.prepare("SELECT input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, total_tokens, duration_ms, timing_quality, stop_reason FROM usage_event WHERE source='miaoshou'").get();
  const markerLeak = JSON.stringify(lens.prepare("SELECT * FROM usage_event WHERE source='miaoshou'").all()).includes('miaoshou-verify-secret');
  closeDatabase(lens);
  check('MS-6 started-only row is filtered until completion', started.totals.rowsNew === 0 && started.runs[0].coverage.rowsScanned === 0, {
    rowsNew: started.totals.rowsNew,
    coverage: started.runs[0].coverage,
  });
  check('MS-7 completion folds cache and records exact duration', completed.totals.rowsNew === 1 && row?.input_tokens === 190
    && row?.cache_read_tokens === 80 && row?.cache_write_tokens === 10 && row?.output_tokens === 20
    && row?.total_tokens === 210 && row?.duration_ms === 15670 && row?.timing_quality === 'exact', { row });
  check('MS-8 prompt text never reaches the store', !markerLeak, { markerLeak });

  createFixture(secondDb);
  putFixture(secondDb, { id: 'msg-old', eventId: 'sevt-old', startId: 'sevt-old-start', updatedAt: 1795524214403 });
  const newDb = cli(args, env);
  check('MS-9 a new database imports older history without a global rebuild', newDb.totals.rowsNew === 1 && newDb.runs[0].rebuild === false, {
    rowsNew: newDb.totals.rowsNew,
    rebuild: newDb.runs[0].rebuild,
  });

  rmSync(firstDb, { force: true });
  createFixture(firstDb);
  putFixture(firstDb, { id: 'msg-new', eventId: 'sevt-new', startId: 'sevt-new-start', updatedAt: 1795524214403 });
  const replaced = cli(args, env);
  lens = openDatabase(dbPath);
  const ids = lens.prepare("SELECT event_id FROM usage_event WHERE source='miaoshou' ORDER BY event_id").all().map((item) => item.event_id);
  closeDatabase(lens);
  check('MS-10 database replacement rebuilds only the rescanned file', replaced.runs[0].rebuild === true
    && replaced.runs[0].rotatedFiles.includes('conversation-first.db')
    && ids.includes('sevt-new') && ids.includes('sevt-old') && !ids.includes('sevt-fixture'), { ids, run: replaced.runs[0] });

  const badDb = join(sourceDir, 'conversation-bad.db');
  const bad = new DatabaseSync(badDb);
  bad.exec('CREATE TABLE chat_messages (wrong TEXT)');
  bad.close();
  lens = openDatabase(dbPath);
  const lastOkBefore = lens.prepare("SELECT last_ok_at FROM source_state WHERE source='miaoshou'").get()?.last_ok_at ?? null;
  closeDatabase(lens);
  const partial = cli(args, env, { allowFailure: true });
  lens = openDatabase(dbPath);
  const partialState = lens.prepare("SELECT last_ok_at, last_error, coverage_json FROM source_state WHERE source='miaoshou'").get();
  closeDatabase(lens);
  check('MS-11 a bad database is visible as partial failure without advancing last_ok_at', partial.ok === false
    && partial.runs[0].coverage.outcome === 'partial' && partial.runs[0].errors.some((error) => error.file === 'conversation-bad.db')
    && partialState.last_ok_at === lastOkBefore && partialState.last_error.includes('conversation-bad.db')
    && !JSON.stringify(partial.runs[0]).includes('miaoshou-verify-secret'), { run: partial.runs[0], state: partialState });

  rmSync(badDb, { force: true });
  const recovered = cli(args, env);
  lens = openDatabase(dbPath);
  const recoveredState = lens.prepare("SELECT last_ok_at, last_error, coverage_json FROM source_state WHERE source='miaoshou'").get();
  const recoveryRuns = lens.prepare("SELECT error, active FROM ingest_run WHERE source='miaoshou' ORDER BY id").all();
  closeDatabase(lens);
  check('MS-12 idle recovery closes the active error and records the transition', recovered.ok === true
    && recovered.runs[0].coverage.outcome === 'complete' && recoveredState.last_error === null && Boolean(recoveredState.last_ok_at)
    && recoveryRuns.some((row) => row.error === null) && !recoveryRuns.some((row) => row.active === 1 && row.error !== null), {
    state: recoveredState, runs: recoveryRuns,
  });
} catch (error) {
  check('MS-6 started-only row is filtered until completion', false, { error: String(error?.message ?? error) });
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, live: liveSummary, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
