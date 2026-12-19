#!/usr/bin/env node
// M21 acceptance: the productized install. Checks that electron-builder produces
// a real Windows NSIS installer, that the packaged app reports version/commit/
// snapshot on the About page, and that the update check is off by default,
// manual-only and never touches the network unless the user turns it on.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { listAdapters } from '../src/adapters/index.mjs';
import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(ROOT, 'src', 'cli.mjs');
const CDP_PORT = 9231;
const SERVE_PORT = 8798;
const FEED_PORT = 8799;
const results = [];
const children = [];

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}

function killTree(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch { /* already gone */ }
}

function waitForFile(url, timeoutMs = 25000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const response = await fetch(url);
        if (response.ok) return resolve(await response.json());
      } catch { /* not up yet */ }
      if (Date.now() - started > timeoutMs) return reject(new Error(`timeout waiting for ${url}`));
      setTimeout(tick, 300);
    };
    tick();
  });
}

async function waitUntil(predicate, timeoutMs = 5000) {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const home = mkdtempSync(join(tmpdir(), 'lens-m21-'));

// M21-1: release identity generator (to a temp path so the artifact is untouched).
const identityPath = join(home, 'build-info.json');
execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-info.mjs'), '--out', identityPath], { cwd: ROOT });
const freshIdentity = JSON.parse(readFileSync(identityPath, 'utf8'));
const head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
check('M21-1 build identity carries version + real HEAD + timestamp + schema', freshIdentity.version === pkg.version
  && freshIdentity.commit === head && !Number.isNaN(Date.parse(freshIdentity.builtAt))
  && freshIdentity.schemaVersion === CURRENT_SCHEMA_VERSION
  && Object.keys(freshIdentity).sort().join() === 'builtAt,commit,schemaVersion,version', { freshIdentity, head });

// M21-2: a real installer exists. If this checkout has not been packaged for
// the current version yet, build into a fresh temp output dir (never deleting an
// existing build, which the sandbox blocks); NSIS binaries come from the
// npmmirror mirror because github.com releases are not reachable here.
function findInstaller(dir) {
  if (!existsSync(dir)) return null;
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^Lens Setup .*\.exe$/i.test(entry.name))
    .map((entry) => join(dir, entry.name))
    .find((file) => file.includes(pkg.version)) ?? null;
}

let installerPath = findInstaller(join(ROOT, 'dist'));
let exePath = join(ROOT, 'dist', 'win-unpacked', 'Lens.exe');
if (!installerPath || !existsSync(exePath)) {
  const outDir = mkdtempSync(join(tmpdir(), 'lens-m21-dist-'));
  // Same prerequisite as `npm run dist`: bake identity before packaging, or the
  // build silently ships the previous version's build-info.json.
  spawnSync(process.execPath, [join(ROOT, 'scripts', 'build-info.mjs')], { cwd: ROOT, encoding: 'utf8' });
  const build = spawnSync('npx', ['electron-builder', '--win', 'nsis', `--config.directories.output=${outDir}`], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: true,
    timeout: 600000,
    env: { ...process.env, ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/' },
  });
  installerPath = findInstaller(outDir);
  exePath = join(outDir, 'win-unpacked', 'Lens.exe');
  if (build.status !== 0 || !installerPath) {
    check('M21-2 Windows NSIS installer is produced by electron-builder', false, { error: 'electron-builder failed', tail: `${build.stdout}${build.stderr}`.slice(-900) });
  }
}
// Read the identity the package was actually built with (a fresh build rewrites
// desktop/build-info.json; a stale one is caught by the version assertion below).
const buildInfoPath = join(ROOT, 'desktop', 'build-info.json');
const buildInfo = existsSync(buildInfoPath) ? JSON.parse(readFileSync(buildInfoPath, 'utf8')) : { version: 'missing', commit: 'unknown' };
const installerSize = installerPath ? statSync(installerPath).size : 0;
const blockmap = installerPath ? `${installerPath}.blockmap` : null;
check('M21-2 Windows NSIS installer is produced by electron-builder', Boolean(installerPath) && installerSize > 50 * 1024 * 1024
  && existsSync(blockmap) && existsSync(exePath)
  && pkg.build?.nsis?.oneClick === false
  && pkg.build?.win?.target?.[0]?.target === 'nsis', {
  installer: installerPath && installerPath.split(/[\\/]/).pop(), sizeMB: Math.round(installerSize / 1048576), blockmap: Boolean(blockmap && existsSync(blockmap)), exe: exePath,
});

// Prepare a temp home: settings pin the port, one event gives the snapshot a
// dataThrough, the collector serves /snapshot for the About page.
writeFileSync(join(home, 'desktop-settings.json'), JSON.stringify({ autostart: false, clickThrough: false, port: SERVE_PORT, updateCheck: false, updateCheckUrl: '', onboardingDone: true }, null, 2));
const configPath = join(home, 'lens.config.json');
writeFileSync(configPath, JSON.stringify({ sources: Object.fromEntries(listAdapters().map((id) => [id, { enabled: false }])) }, null, 2));
const initRun = spawnSync(process.execPath, [CLI, 'init', '--json'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, LENS_HOME: home } });
if (initRun.status !== 0) throw new Error(`init failed: ${initRun.stderr}`);
const seedDb = new DatabaseSync(join(home, 'lens.db'));
seedDb.prepare(
  `INSERT INTO usage_event (source, event_id, model_raw, model_display, ts_utc, ts_local_day,
     input_tokens, output_tokens, total_tokens, token_quality, timing_quality, ingested_at)
   VALUES ('dsh', 'm21-1', 'dfmodel', 'DeepSeek-V4-Flash', ?, ?, 1000, 100, 1100, 'recorded', 'exact', ?)`,
).run('2026-11-20T05:00:00.000Z', '2026-11-20', '2026-11-20T05:01:00.000Z');
const seedSchema = seedDb.prepare('SELECT MAX(version) v FROM schema_version').get().v;
seedDb.close();

const serve = spawn(process.execPath, [CLI, 'serve', '--config', configPath, '--port', String(SERVE_PORT)], {
  cwd: ROOT,
  env: { ...process.env, LENS_HOME: home },
  stdio: 'ignore',
  windowsHide: true,
});
children.push(serve);
await waitForFile(`http://127.0.0.1:${SERVE_PORT}/health`);

// Stub update feed: every GET is counted, so "no network while disabled" and
// "one request per manual check" are observable facts rather than claims.
let feedHits = 0;
const feed = http.createServer((req, res) => {
  feedHits += 1;
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ version: '9.9.9', notes: 'stub manifest' }));
});
await new Promise((resolve) => feed.listen(FEED_PORT, '127.0.0.1', resolve));

// Launch the packaged app itself, not the dev shell.
const appEnv = { ...process.env, LENS_HOME: home };
delete appEnv.ELECTRON_RUN_AS_NODE;
const app = spawn(exePath, [`--user-data-dir=${join(home, 'electron-profile')}`, `--remote-debugging-port=${CDP_PORT}`], {
  cwd: ROOT,
  env: appEnv,
  stdio: 'ignore',
  windowsHide: true,
});
children.push(app);

let targets = [];
try {
  targets = await waitForFile(`http://127.0.0.1:${CDP_PORT}/json/list`);
} catch (error) {
  check('M21-3 packaged Lens.exe starts and exposes the dashboard', false, { error: String(error.message) });
}
const dashboardTarget = Array.isArray(targets) ? targets.find((target) => target.url.includes('dashboard.html')) : null;

async function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const exceptions = [];
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params?.exceptionDetails?.text ?? 'exception');
  });
  await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));
  const evaluate = (expression) => new Promise((resolve, reject) => {
    const callId = ++id;
    pending.set(callId, (message) => {
      if (message.result?.exceptionDetails) reject(new Error(JSON.stringify(message.result.exceptionDetails)));
      else resolve(message.result?.result?.value);
    });
    ws.send(JSON.stringify({ id: callId, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  return { evaluate, close: () => ws.close(), exceptions };
}

let info = null;
let updateSettings = null;
let disabledCheck = null;
let about = null;
let checkResult = null;
let checkAgain = null;
let invalidUrl = null;
let afterDisable = null;
let dashboard = null;
let snapshotBridge = null;
let bridgePort = null;

if (dashboardTarget) {
  dashboard = await connect(dashboardTarget);
  info = await dashboard.evaluate('window.lens.getAppInfo()');
  bridgePort = await dashboard.evaluate('window.lens.getPort()');
  snapshotBridge = await dashboard.evaluate("window.lens.api('/snapshot')");
  updateSettings = await dashboard.evaluate('window.lens.getUpdateSettings()');
  disabledCheck = await dashboard.evaluate('window.lens.checkUpdate()');
  const hitsBeforeManual = feedHits;

  check('M21-3 packaged app reports packaged=true and a commit that exists', info?.packaged === true
    && info.version === pkg.version && info.version === buildInfo.version && info.commit === buildInfo.commit
    && (() => { try { execFileSync('git', ['cat-file', '-e', `${info.commit}^{commit}`], { cwd: ROOT, stdio: 'ignore' }); return true; } catch { return false; } })(), { info, buildInfo });

  // Settings lives inside the dashboard window now: openSettings() asks the
  // main process to navigate it, and the same ids drive the flow below.
  await dashboard.evaluate('window.lens.openSettings()');
  const settingsShown = await waitUntil(async () => (await dashboard.evaluate(
    `!document.getElementById('view-settings').classList.contains('hidden')`,
  )) === true);
  if (settingsShown) {
    await waitUntil(async () => /数据截至|serve 未连接/.test(await dashboard.evaluate(
      `document.getElementById('app-snapshot').textContent`,
    )));
    about = await dashboard.evaluate(`(() => ({
      version: document.getElementById('app-version').textContent,
      commit: document.getElementById('app-commit').textContent,
      built: document.getElementById('app-built').textContent,
      runtime: document.getElementById('app-runtime').textContent,
      snapshot: document.getElementById('app-snapshot').textContent,
      checked: document.getElementById('update-check').checked,
      urlDisabled: document.getElementById('update-url').disabled,
      buttonDisabled: document.getElementById('check-update').disabled,
      result: document.getElementById('update-result').textContent,
    }))()`);

    // Enable + point at the stub, then click the real button.
    await dashboard.evaluate(`window.lens.setUpdateSettings({ updateCheck: true, updateCheckUrl: 'http://127.0.0.1:${FEED_PORT}/latest.json' })`);
    await dashboard.evaluate(`(() => { document.getElementById('update-check').checked = true; document.getElementById('update-check').dispatchEvent(new Event('change')); })()`);
    // The switch persists asynchronously and only then enables the button; poll
    // instead of sleeping so a slow disk never turns this into a flaky click.
    await waitUntil(async () => (await dashboard.evaluate(`document.getElementById('check-update').disabled`)) === false);
    await dashboard.evaluate(`document.getElementById('check-update').click()`);
    await waitUntil(async () => /发现新版本|已是最新|检查失败/.test(await dashboard.evaluate(`document.getElementById('update-result').textContent`)));
    checkResult = await dashboard.evaluate(`document.getElementById('update-result').textContent`);
    const hitsAfterFirst = feedHits;
    await waitUntil(async () => (await dashboard.evaluate(`document.getElementById('check-update').disabled`)) === false);
    await dashboard.evaluate(`document.getElementById('check-update').click()`);
    await waitUntil(async () => /发现新版本|已是最新|检查失败/.test(await dashboard.evaluate(`document.getElementById('update-result').textContent`)) && feedHits === 2);
    checkAgain = await dashboard.evaluate(`document.getElementById('update-result').textContent`);

    invalidUrl = await dashboard.evaluate(`window.lens.setUpdateSettings({ updateCheckUrl: 'file:///C:/x.json' })`);
    await dashboard.evaluate(`window.lens.setUpdateSettings({ updateCheck: false, updateCheckUrl: '' })`);
    afterDisable = await dashboard.evaluate('window.lens.checkUpdate()');
    await waitUntil(() => {
      const saved = JSON.parse(readFileSync(join(home, 'desktop-settings.json'), 'utf8'));
      return saved.updateCheck === false && saved.updateCheckUrl === '';
    }, 5000);

    check('M21-4 About page shows version, commit, build time, runtime and snapshot', about.version === buildInfo.version
      && about.commit === buildInfo.commit && about.built !== '—' && /Electron/.test(about.runtime)
      && /数据截至 2026-11-20 05:00:00/.test(about.snapshot) && new RegExp(`schema v${seedSchema}`).test(about.snapshot), { ...about, bridgePort, snapshotBridge, exceptions: dashboard.exceptions });

    check('M21-5 update check is off by default and starts zero network requests', updateSettings?.updateCheck === false
      && updateSettings?.updateCheckUrl === '' && disabledCheck?.status === 'disabled'
      && about.checked === false && about.urlDisabled === true && about.buttonDisabled === true
      && hitsBeforeManual === 0, { updateSettings, disabledCheck, checked: about.checked, hitsBeforeManual });

    check('M21-6 explicit enable + one manual check hits the feed exactly once', /发现新版本 9\.9\.9/.test(checkResult)
      && hitsAfterFirst === 1, { checkResult, hitsAfterFirst });

    check('M21-7 a second check is still manual (one more GET) and disabling blocks again', hitsAfterFirst === 1
      && /发现新版本 9\.9\.9/.test(checkAgain) && feedHits === 2
      && invalidUrl?.ok === false && afterDisable?.status === 'disabled', { checkAgain, feedHits, invalidUrl, afterDisable });
  }
}

// M21-8: policy surface — renderer never talks to the network, main has exactly
// one update call site, settings persisted on disk, docs state the default.
const persisted = JSON.parse(readFileSync(join(home, 'desktop-settings.json'), 'utf8'));
const rendererFiles = ['desktop/renderer/renderer.js', 'desktop/renderer/dashboard.js'];
const renderersClean = rendererFiles.every((file) => !/\bfetch\(|XMLHttpRequest|EventSource/.test(readFileSync(join(ROOT, file), 'utf8')));
const mainSource = readFileSync(join(ROOT, 'desktop', 'main.mjs'), 'utf8');
const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
check('M21-8 network policy holds: renderers clean, one main-process call site, persisted settings, docs note', renderersClean
  && (mainSource.match(/checkForUpdate\(/g) ?? []).length === 1
  && /settings\.updateCheck !== true/.test(mainSource)
  && persisted.updateCheck === false && persisted.updateCheckUrl === ''
  && /更新检查默认关|默认关闭/.test(changelog), { renderersClean, persisted, hits: feedHits });

function cleanup() {
  for (const child of children) killTree(child.pid);
  try { feed?.close(); } catch { /* already closed */ }
  try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* locked */ }
}
process.on('exit', cleanup);
for (const child of children) killTree(child.pid);
await new Promise((resolve) => feed.close(resolve));
cleanup();

const failed = results.filter((row) => !row.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
