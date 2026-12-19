import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const desktopDir = fileURLToPath(new URL('../desktop', import.meta.url));
const js = readFileSync(join(desktopDir, 'renderer', 'dashboard.js'), 'utf8');
const fnSrc = js.match(/function guideModeFrom\(snapshot, hasData,[\s\S]*?\n\}/)?.[0];
assert.ok(fnSrc, 'guideModeFrom must exist');
const guideModeFrom = new Function(`${fnSrc}\nreturn guideModeFrom;`)();

const collector = (id, overrides = {}) => ({
  id, label: id, enabled: true, status: 'ok', requests: 0, activitySessions: 0, lastRun: null, lastOkAt: null, ...overrides,
});
const snapshot = ({
  ticking = false, ticks = 1, requests = 0, firstRun = false,
  collectors = [collector('codearts')], enabled = collectors.filter((c) => c.enabled).length,
  backup = { enabled: false },
} = {}) => ({
  summary: { enabled, requests, collector: { ticking, ticks, progress: ticking ? { sourcesTotal: 1 } : null } },
  risks: { firstRun, backup },
  collectors,
});

test('first-run guide mode follows starting/importing/done/none transitions', () => {
  const importing = snapshot({ ticking: true });
  assert.equal(guideModeFrom(importing, false), 'importing', 'a live tick always shows source progress');
  assert.equal(guideModeFrom(importing, true), 'importing', 'a re-import still shows progress even with rows');

  const preTick = snapshot({ ticks: 0, firstRun: true });
  assert.equal(guideModeFrom(preTick, false), 'importing', 'fresh install before the first tick waits on the import panel');

  const emptyFirstRun = snapshot({ ticks: 1, requests: 0, firstRun: true });
  assert.equal(guideModeFrom(emptyFirstRun, false), 'none', 'no data and no runs is the honest waiting state');

  const firstImportDone = snapshot({
    ticks: 1, requests: 120, firstRun: true,
    collectors: [collector('codearts', { requests: 120 })],
  });
  assert.equal(guideModeFrom(firstImportDone, false), 'done', 'first tick that produced rows lands on the summary');

  const migrated = snapshot({
    ticks: 3, requests: 120, firstRun: false,
    collectors: [collector('codearts', { requests: 120, lastRun: '2026-12-19T00:00:00Z' })],
  });
  assert.equal(guideModeFrom(migrated, true), null, 'an existing library hides the guide');
  assert.equal(guideModeFrom(migrated, false), null, 'old rows outside the default range do not trigger onboarding');
});

test('guide done stays visible after an observed import and respects dismissal', () => {
  const done = snapshot({
    ticks: 1, requests: 50, firstRun: true,
    collectors: [collector('codearts', { requests: 50 })],
  });
  assert.equal(guideModeFrom(done, true, { observedImport: true }), 'done');
  assert.equal(guideModeFrom(done, true, { dismissed: true }), null, 'dismissed hides even importing');
  assert.equal(guideModeFrom(snapshot({ ticking: true }), false, { dismissed: true }), null);

  const disabledOnly = snapshot({
    collectors: [collector('codearts', { enabled: false, requests: 50, lastRun: '2026-12-19T00:00:00Z' })],
    firstRun: true,
  });
  assert.equal(guideModeFrom(disabledOnly, false, { observedImport: true }), 'none', 'disabled history alone is not a done import');
});

test('importing card renders source-level segments, collapse and done tips', () => {
  assert.ok(js.includes('function updateImportingGuide(host, snapshot)'));
  assert.ok(js.includes('GUIDE_NO_LOGS_RE'));
  assert.ok(js.includes('progress?.completed'));
  assert.ok(js.includes('首次导入进度（按来源计）'));
  assert.ok(js.includes('正在导入'));
  assert.ok(js.includes('FIRST RUN · 已完成'));
  assert.ok(js.includes('开机自启'));
  assert.ok(js.includes('自动备份'));
});
