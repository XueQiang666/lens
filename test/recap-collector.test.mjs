import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { listAdapters } from '../src/adapters/index.mjs';
import { openDatabase } from '../src/db/index.mjs';
import { createRecapCollector } from '../src/realtime/recap-collector.mjs';
import { readServeAuth } from '../src/realtime/auth-token.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

function userRow(text) {
  return JSON.stringify({
    type: 'user',
    timestamp: new Date().toISOString(),
    origin: { kind: 'human' },
    message: { role: 'user', content: [{ type: 'text', text }] },
  });
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for recap collector');
}

test('resident recap collector captures new transcript rows without a manual CLI run', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lens-recap-collector-'));
  const projectsDir = path.join(root, 'projects');
  const dir = path.join(projectsDir, 'D--workspace-demo');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'sess-auto.jsonl');
  writeFileSync(file, `${userRow('第一条')}\n`);
  const db = openDatabase(':memory:');
  let commits = 0;
  const collector = createRecapCollector({
    db,
    config: { timezone: 'Asia/Shanghai', sources: { qoder: { enabled: true, projectsDir } }, recap: { skillUsagePath: null } },
    initialDelayMs: 5,
    intervalMs: 30,
    onCommit: () => { commits += 1; },
  });
  try {
    collector.start();
    await waitFor(() => db.prepare('SELECT COUNT(*) AS n FROM recap_day').get().n === 1);
    assert.ok(collector.status.runs >= 1);
    assert.ok(commits >= 1);

    appendFileSync(file, `${userRow('第二条')}\n`);
    await waitFor(() => db.prepare('SELECT SUM(messages) AS n FROM recap_day').get().n === 2);
    assert.ok(collector.status.runs >= 2);
    assert.ok(commits >= 2);
    assert.equal(collector.status.lastError, null);
  } finally {
    collector.stop();
    await waitFor(() => !collector.status.ticking);
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('resident recap collector stays idle when Qoder capture is disabled', async () => {
  const db = openDatabase(':memory:');
  try {
    const collector = createRecapCollector({
      db,
      config: { sources: { qoder: { enabled: false, projectsDir: 'unused' } } },
    });
    assert.equal(await collector.collectOnce(), null);
    assert.equal(collector.status.runs, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recap_day').get().n, 0);
  } finally {
    db.close();
  }
});

test('serve wires automatic recap capture into the live API', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'lens-recap-serve-'));
  const projectsDir = path.join(root, 'projects');
  const dir = path.join(projectsDir, 'D--workspace-demo');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'sess-serve.jsonl');
  writeFileSync(file, `${userRow('自动采集第一条')}\n`);
  const configFile = path.join(root, 'lens.config.json');
  writeFileSync(configFile, JSON.stringify({
    timezone: 'Asia/Shanghai',
    realtime: { port: 0, recapInitialDelayMs: 20, recapIntervalMs: 50 },
    recap: { skillUsagePath: null },
    sources: Object.fromEntries(listAdapters().map((id) => [id, { enabled: id === 'qoder', projectsDir }])),
  }));
  const dbPath = path.join(root, 'lens.db');
  const child = spawn(process.execPath, [CLI_PATH, 'serve', '--config', configFile, '--db', dbPath, '--json'], {
    env: { ...process.env, LENS_HOME: root },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  try {
    await waitFor(() => /"port":\s*\d+/.test(stdout), 10000).catch((error) => {
      throw new Error(`${error.message}\nstdout: ${stdout}\nstderr: ${stderr}`);
    });
    const port = Number(stdout.match(/"port":\s*(\d+)/)?.[1]);
    const authToken = readServeAuth(root, { port })?.token;
    assert.ok(authToken, 'serve must publish its local boot credential');
    assert.ok(port > 0, stderr || stdout);
    await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/recap?days=1`, { headers: { Authorization: `Bearer ${authToken}` } });
      if (!response.ok) return false;
      const data = await response.json();
      return data.totals?.sessions === 1;
    });
    appendFileSync(file, `${userRow('自动采集第二条')}\n`);
    await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/recap?days=1`, { headers: { Authorization: `Bearer ${authToken}` } });
      if (!response.ok) return false;
      const data = await response.json();
      return data.totals?.human === 2;
    });
    const health = await (await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: `Bearer ${authToken}` },
    })).json();
    assert.equal(health.recapCollector.lastError, null);
    assert.ok(health.recapCollector.runs >= 2);
  } finally {
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once('exit', resolve);
    });
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
