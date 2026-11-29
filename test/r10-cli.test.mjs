import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { insertAlert } from '../src/store/alerts.mjs';
import { insertEvents } from '../src/store/events.mjs';
import { makeTempHome, runCli } from './helpers.mjs';

function event(id) {
  return {
    source: 'fixture', event_id: id, session_id: id, project_key: id,
    ts_utc: '2026-11-24T10:00:00.000Z', input_tokens: 1, output_tokens: 1,
  };
}

test('D91 D99 CLI limits clamp negative values and fall back on NaN', async () => {
  const { dir, dbPath, env, cleanup } = makeTempHome();
  try {
    const db = openDatabase(dbPath);
    insertEvents(db, [event('a'), event('b'), event('c')]);
    for (let index = 0; index < 3; index += 1) {
      insertAlert(db, {
        kind: 'ttft', source: 'fixture', ts_utc: `2026-11-24T10:00:0${index}.000Z`,
        value: 1, threshold: 2, message: 'test',
      });
    }
    closeDatabase(db);

    const negativeAlerts = runCli(['alerts', '--limit', '-1', '--json', '--db', dbPath], { env });
    assert.equal(negativeAlerts.status, 0, negativeAlerts.stderr);
    assert.equal(JSON.parse(negativeAlerts.stdout).alerts.length, 1);
    const nanAlerts = runCli(['alerts', '--limit', 'NaN', '--json', '--db', dbPath], { env });
    assert.equal(nanAlerts.status, 0, nanAlerts.stderr);
    assert.equal(JSON.parse(nanAlerts.stdout).alerts.length, 3);

    const negativeReport = runCli(['report', 'project', '--limit', '-1', '--json', '--db', dbPath], { env });
    assert.equal(negativeReport.status, 0, negativeReport.stderr);
    assert.equal(JSON.parse(negativeReport.stdout).rows.length, 1);
  } finally {
    cleanup();
  }
});

test('D101 recap --llm failure returns a nonzero exit and ok=false', async () => {
  const { dir, env, cleanup } = makeTempHome();
  try {
    const projectsDir = join(dir, 'projects');
    mkdirSync(projectsDir, { recursive: true });
    const configPath = join(dir, 'lens.config.json');
    writeFileSync(configPath, JSON.stringify({
      sources: { qoder: { projectsDir } },
      recap: { baseUrl: 'http://127.0.0.1:1' },
    }));
    const result = runCli(['recap', '--no-collect', '--llm', '--json', '--config', configPath, '--db', join(dir, 'lens.db')], { env, timeout: 15000 });
    assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.ok, false);
    assert.equal(summary.llm.ok, false);
    assert.match(summary.llm.error, /ollama request failed/i);
  } finally {
    cleanup();
  }
});

test('D100 serve shutdown is guarded and does not force-exit before cleanup', () => {
  const source = readFileSync(new URL('../src/cli.mjs', import.meta.url), 'utf8');
  assert.match(source, /let shuttingDown = false/);
  assert.match(source, /if \(shuttingDown\) return/);
  const shutdownBlock = source.slice(source.indexOf('let shuttingDown = false'), source.indexOf("process.on('SIGINT'"));
  assert.doesNotMatch(shutdownBlock, /process\.exit\(/);
  assert.match(shutdownBlock, /process\.exitCode = 0/);
});
