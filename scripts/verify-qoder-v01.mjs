#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.mjs';
import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { defaultQoderCreditsDbPath } from '../src/adapters/qoder-credits.mjs';
import { qoderAdapter, qoderDesktopAdapter } from '../src/adapters/qoder.mjs';
import { extractText } from '../src/qoder/estimate.mjs';
import { readFileSnapshot } from '../src/adapters/file-state.mjs';
import { scanSessionFiles } from '../src/qoder/scan.mjs';

const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const outPath = outIndex >= 0 ? args[outIndex + 1] : null;
const lensPath = join(process.env.LENS_HOME || join(homedir(), '.lens'), 'lens.db');
const sourcePath = defaultQoderCreditsDbPath();
const projectsDir = join(homedir(), '.qoder-cn', 'projects');
const hash = (value) => createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 12);
const snapshotDir = mkdtempSync(join(tmpdir(), 'lens-v01-snapshot-'));
const lensSnapshot = join(snapshotDir, 'lens.db');
const sourceSnapshot = join(snapshotDir, 'source.db');
const transcriptSnapshot = join(snapshotDir, 'transcripts');

function snapshotDatabase(dbPath, target) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec(`VACUUM INTO '${target.replaceAll('\\', '/').replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
}

let lens;
let source;
try {
  snapshotDatabase(lensPath, lensSnapshot);
  const migratedSnapshot = openDatabase(lensSnapshot);
  closeDatabase(migratedSnapshot);
  snapshotDatabase(sourcePath, sourceSnapshot);
  lens = new DatabaseSync(lensSnapshot, { readOnly: true });
  source = new DatabaseSync(sourceSnapshot, { readOnly: true });
  lens.exec('BEGIN');
  source.exec('BEGIN');
  const usage = lens.prepare(`SELECT session_id, event_id, turn_id, ts_utc,
    credits, credits_excluded, COALESCE(credits, credits_excluded) AS raw_credits, credit_unit
    FROM usage_event WHERE source='qoder' AND (credits IS NOT NULL OR credits_excluded IS NOT NULL)
    ORDER BY session_id, ts_utc`).all();
  const lensTurns = lens.prepare(`SELECT session_id, turn_id, event_id, ts_utc, credits
    FROM credit_event WHERE source='qoder' ORDER BY session_id, ts_utc`).all();
  const sourceTurns = source.prepare(`SELECT session_id, turn_id, message_id, created_at, turn_credits
    FROM chat_session_messages WHERE turn_credits IS NOT NULL AND turn_id IS NOT NULL
    ORDER BY session_id, created_at`).all();
  const lensTurnKeys = new Set(lensTurns.map((row) => `${row.session_id}\u0000${row.turn_id}`));
  const sourceTurnKeys = new Set(sourceTurns.map((row) => `${row.session_id}\u0000${row.turn_id}`));
  const sessionIds = new Set(sourceTurns.map((row) => row.session_id));
  const files = (await scanSessionFiles(projectsDir)).filter((file) => sessionIds.has(file.sessionId));
  const manifest = [];
  mkdirSync(transcriptSnapshot, { recursive: true });
  for (const file of files) {
    const snapshot = await readFileSnapshot(file, 0);
    const target = join(transcriptSnapshot, file.relPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, snapshot.buffer);
    manifest.push({ relPath: file.relPath, bytes: snapshot.bytesRead, sha256: createHash('sha256').update(snapshot.buffer).digest('hex') });
  }
  manifest.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const manifestHash = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  const snapshotAt = new Date().toISOString();
  const frozenFiles = (await scanSessionFiles(transcriptSnapshot)).filter((file) => sessionIds.has(file.sessionId));
  const assistantToTurn = new Map();
  const rootMatches = new Map();
  const turnRequestStats = new Map();

  for (const file of frozenFiles) {
    let currentTurnId = null;
    const text = readFileSync(file.path, 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const message = entry.message && typeof entry.message === 'object' ? entry.message : null;
      const messageText = message ? extractText(message.content) : '';
      if (entry.type === 'user' && typeof entry.promptId === 'string' && entry.promptId && entry.uuid) {
        // Mirror src/qoder/parse.mjs: a tool-result line repeats the promptId of
        // the turn that opened it, so advancing on it would invent a turn per
        // tool call. Notification-triggered turns are stored with the
        // `task-notification:` prefix the ledger uses.
        const isToolResult = Boolean(entry.toolUseResult) || Boolean(entry.sourceToolAssistantUUID);
        if (!isToolResult) {
          currentTurnId = messageText.startsWith('[SYSTEM NOTIFICATION') ? `task-notification:${entry.uuid}` : String(entry.uuid);
          const key = `${file.sessionId}\u0000${currentTurnId}`;
          if (sourceTurnKeys.has(key)) rootMatches.set(key, entry.timestamp ?? null);
        }
      }
      if (entry.type === 'system' && entry.subtype === 'compact_boundary' && Array.isArray(entry.modelRequestIds)) {
        const compactUsage = entry.compactUsage && typeof entry.compactUsage === 'object' ? entry.compactUsage : null;
        for (const requestId of entry.modelRequestIds) {
          if (typeof requestId !== 'string' || !requestId || !currentTurnId) continue;
          assistantToTurn.set(`${file.sessionId}\u0000${requestId}`, currentTurnId);
          const key = `${file.sessionId}\u0000${currentTurnId}`;
          if (!sourceTurnKeys.has(key)) continue;
          const stat = turnRequestStats.get(key) ?? { requests: 0, billedRequests: 0, requestCredits: 0 };
          stat.requests += 1;
          if (compactUsage && Number.isFinite(compactUsage.credits)) {
            stat.billedRequests += 1;
            stat.requestCredits += Number(compactUsage.credits);
          }
          turnRequestStats.set(key, stat);
        }
      }
      if (entry.type !== 'assistant' || !message) continue;
      if (entry.uuid && currentTurnId) assistantToTurn.set(`${file.sessionId}\u0000${entry.uuid}`, currentTurnId);
      const usageRecord = message.usage && typeof message.usage === 'object' ? message.usage : null;
      const isRequestTail = Boolean(usageRecord) || (typeof message.stop_reason === 'string' && message.stop_reason);
      if (!isRequestTail || !currentTurnId) continue;
      const key = `${file.sessionId}\u0000${currentTurnId}`;
      if (!sourceTurnKeys.has(key)) continue;
      const stat = turnRequestStats.get(key) ?? { requests: 0, billedRequests: 0, requestCredits: 0 };
      stat.requests += 1;
      if (usageRecord && Number.isFinite(usageRecord.credits)) {
        stat.billedRequests += 1;
        stat.requestCredits += Number(usageRecord.credits);
      }
      turnRequestStats.set(key, stat);
    }
  }

  const transcriptStable = frozenFiles.length === files.length;

  let mappedUsageRows = 0;
  let usageRowsInTurnSessions = 0;
  let usageRowsOutsideTurnSessions = 0;
  let overlappingUsageRows = 0;
  let overlappingUsageSum = 0;
  const overlapExamples = [];
  const expectedExcluded = new Map();
  const storedTurnMismatches = [];
  for (const row of usage) {
    if (!sessionIds.has(row.session_id)) {
      usageRowsOutsideTurnSessions += 1;
      continue;
    }
    usageRowsInTurnSessions += 1;
    const turnId = assistantToTurn.get(`${row.session_id}\u0000${row.event_id}`);
    if (!turnId) continue;
    mappedUsageRows += 1;
    if (row.turn_id !== turnId) storedTurnMismatches.push({ event: hash(row.event_id), stored: hash(row.turn_id), expected: hash(turnId) });
    if (!lensTurnKeys.has(`${row.session_id}\u0000${turnId}`)) continue;
    overlappingUsageRows += 1;
    overlappingUsageSum += Number(row.raw_credits);
    expectedExcluded.set(`${row.session_id}\u0000${row.event_id}`, Number(row.raw_credits));
    if (overlapExamples.length < 10) {
      const turn = lensTurns.find((item) => item.session_id === row.session_id && item.turn_id === turnId);
      overlapExamples.push({
        session: hash(row.session_id), turn: hash(turnId), request: hash(row.event_id),
        ts: row.ts_utc, requestCredits: row.raw_credits, turnCredits: turn?.credits ?? null,
      });
    }
  }

  const excludedRows = lens.prepare(`SELECT session_id, event_id, credits_excluded
    FROM usage_event WHERE source='qoder' AND credits_excluded IS NOT NULL`).all();
  const excluded = excludedRows.reduce((acc, row) => {
    acc.rows += 1;
    acc.credits += Number(row.credits_excluded);
    return acc;
  }, { rows: 0, credits: 0 });
  const actualExcluded = new Map(excludedRows.map((row) => [`${row.session_id}\u0000${row.event_id}`, Number(row.credits_excluded)]));
  const excludedSetMatches = expectedExcluded.size === actualExcluded.size
    && [...expectedExcluded.keys()].every((key) => actualExcluded.has(key))
    && [...expectedExcluded.entries()].every(([key, value]) => Math.abs(actualExcluded.get(key) - value) < 1e-9);
  const sourceTurnCredits = new Map(sourceTurns.map((row) => [`${row.session_id}\u0000${row.turn_id}`, Number(row.turn_credits)]));
  const lensTurnCredits = new Map(lensTurns.map((row) => [`${row.session_id}\u0000${row.turn_id}`, Number(row.credits)]));
  const turnCreditMismatches = [...sourceTurnCredits].filter(([key, value]) => Math.abs((lensTurnCredits.get(key) ?? NaN) - value) > 1e-9).length;
  const sums = lens.prepare(`SELECT
    COALESCE(SUM(credits), 0) AS effectiveUsageCredits,
    COALESCE(SUM(COALESCE(credits, credits_excluded)), 0) AS rawUsageCredits
    FROM usage_event WHERE source='qoder'`).get();
  const turnSum = lensTurns.reduce((total, row) => total + Number(row.credits), 0);

  const usageSessions = new Set(usage.map((row) => row.session_id));
  const ranked = sourceTurns.reduce((map, row) => {
    const key = row.session_id;
    const acc = map.get(key) ?? { session: key, turns: 0 };
    acc.turns += 1;
    map.set(key, acc);
    return map;
  }, new Map());
  const sampleSessions = [...ranked.values()].filter((row) => usageSessions.has(row.session) && files.some((file) => file.sessionId === row.session))
    .sort((a, b) => b.turns - a.turns).slice(0, 3).map((row) => row.session);
  const sample = sampleSessions.flatMap((sessionId) => sourceTurns
    .filter((turn) => turn.session_id === sessionId && lensTurnKeys.has(`${turn.session_id}\u0000${turn.turn_id}`))
    .slice(0, 10)
    .map((turn) => {
      const key = `${turn.session_id}\u0000${turn.turn_id}`;
      const stat = turnRequestStats.get(key) ?? { requests: 0, billedRequests: 0, requestCredits: 0 };
      return {
        session: hash(turn.session_id), turn: hash(turn.turn_id), rootTs: rootMatches.get(key) ?? null,
        sourceCreatedAt: new Date(Number(turn.created_at)).toISOString(),
        requests: stat.requests, billedRequests: stat.billedRequests, requestCredits: stat.requestCredits,
        turnCredits: turn.turn_credits,
      };
    }));

  const parserVersions = Object.fromEntries(lens.prepare("SELECT source, cursor_json FROM source_state WHERE source IN ('qoder','qoder-desktop')").all().map((row) => {
    try { return [row.source, JSON.parse(row.cursor_json)?.parserVersion ?? null]; } catch { return [row.source, null]; }
  }));
  const report = {
    schemaVersion: lens.prepare('SELECT MAX(version) AS version FROM schema_version').get()?.version ?? null,
    parserVersions,
    snapshot: { at: snapshotAt, transcriptManifestHash: manifestHash, transcriptStable, databaseSnapshots: true },
    source: { turnRows: sourceTurns.length, turnSessions: sessionIds.size, transcriptSessions: files.length },
    lens: { turnRows: lensTurns.length, usageCreditRows: usage.length },
    mapping: {
      matchedRoots: sourceTurns.filter((turn) => rootMatches.has(`${turn.session_id}\u0000${turn.turn_id}`)).length,
      usageRowsInTurnSessions, usageRowsOutsideTurnSessions, mappedUsageRows,
      unresolvedRowsInTurnSessions: usageRowsInTurnSessions - mappedUsageRows,
      storedTurnMismatches: storedTurnMismatches.length, turnCreditMismatches,
      overlappingUsageRows, overlappingUsageSum,
      excludedRows: excluded.rows, excludedCredits: excluded.credits, excludedSetMatches,
      effectiveUsageCredits: sums.effectiveUsageCredits, rawUsageCredits: sums.rawUsageCredits,
      turnCredits: turnSum, combinedCredits: Number(sums.effectiveUsageCredits) + turnSum,
    },
    sample: { sessions: sampleSessions.map(hash), turns: sample.length, rows: sample },
    overlapExamples,
  };

  assert.equal(report.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.equal(report.snapshot.transcriptStable, true, 'transcript file manifest must stay stable during the audit');
  assert.equal(report.source.turnRows, report.lens.turnRows, 'source and Lens turn snapshots must match');
  assert.deepEqual([...sourceTurnKeys].sort(), [...lensTurnKeys].sort(), 'source and Lens turn key sets must match exactly');
  assert.equal(report.mapping.turnCreditMismatches, 0, 'source and Lens turn credits must match per key');
  // Compare against the version this build parses with, not a literal: a bump
  // must not need a matching edit here, and a stored cursor that lags the
  // adapter is exactly the drift this audit is meant to catch.
  assert.equal(report.parserVersions.qoder, qoderAdapter.parserVersion, 'Qoder CN cursor must match the adapter parserVersion');
  assert.equal(report.parserVersions['qoder-desktop'], qoderDesktopAdapter.parserVersion, 'Qoder Desktop cursor must match the adapter parserVersion');
  assert.ok(sampleSessions.length >= 3, 'sample must cover at least 3 sessions');
  assert.ok(sample.length >= 30, 'sample must cover at least 30 turns');
  assert.ok(report.mapping.matchedRoots >= 300, 'transcript root mapping must cover the current turn history');
  assert.equal(report.mapping.mappedUsageRows, report.mapping.usageRowsInTurnSessions, 'every request-credit row in a turn session must map to a transcript root');
  assert.equal(report.mapping.storedTurnMismatches, 0, 'stored usage turn_id must match the transcript root mapping');
  assert.equal(report.mapping.excludedSetMatches, true, 'excluded event IDs and values must match the audited overlap exactly');
  assert.equal(report.mapping.excludedRows, report.mapping.overlappingUsageRows, 'every mapped overlap must be excluded exactly once');
  assert.ok(Math.abs(report.mapping.excludedCredits - report.mapping.overlappingUsageSum) < 1e-9, 'excluded credit sum must match the audited overlap');
  assert.ok(Math.abs(report.mapping.combinedCredits - (report.mapping.rawUsageCredits + report.mapping.turnCredits - report.mapping.overlappingUsageSum)) < 1e-9);

  if (outPath) {
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify({ ok: true, outPath, summary: report.mapping, sampleTurns: sample.length }, null, 2));
  } else {
    console.log(JSON.stringify({ ok: true, ...report }, null, 2));
  }
} finally {
  source?.close();
  lens?.close();
  rmSync(snapshotDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
