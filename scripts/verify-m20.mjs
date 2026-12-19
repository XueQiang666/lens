#!/usr/bin/env node
// M20 acceptance: webSecurity restored, renderers hold zero network privileges.
// Static policy checks (no renderer fetch/SSE, whitelist, CSP), then a real
// Electron on a temp serve: bridge reads match an independent HTTP snapshot,
// a bridge POST reaches serve, live SSE frames are fanned out over IPC, all
// views render, and no renderer security warning or exception appears.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import electronPath from 'electron';

import { isTrustedSenderUrl, validateRequest } from '../desktop/ipc-bridge.mjs';
import { listAdapters } from '../src/adapters/index.mjs';
import { runBackup } from '../src/store/backup.mjs';
import { readServeAuth } from '../src/realtime/auth-token.mjs';
import { assertRenderHealth } from './render-health.mjs';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(projectRoot, 'src', 'cli.mjs');
const results = [];
let authToken = null;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name, pass, evidence) {
  results.push({ name, pass: Boolean(pass), evidence });
}
function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { Authorization: `Bearer ${authToken}` } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}
async function waitFor(predicate, timeoutMs, stepMs = 200) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true;
    await wait(stepMs);
  }
  return false;
}
function killTree(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
  else process.kill(pid, 'SIGTERM');
}
function cli(args, env) {
  return spawnSync(process.execPath, [CLI_PATH, ...args, '--json'], { encoding: 'utf8', env: { ...process.env, ...env } });
}
function nowStamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
function quaLine(time, messageId) {
  const payload = {
    conversation_id: 'c1', conversation_request_id: `r-${messageId}`, message_id: messageId, model: 'hy4flash-free',
    prompt_tokens: '1000', completion_tokens: '100', total_tokens: '1100', ttft_ms: '800', total_cost_ms: '4000',
    finish_flag: 'done', finish_reason: 'stop',
  };
  return `[${time}] [Info] [pid=1] [ModelProvider]  [SseMonitor#m20] qua.end: ${JSON.stringify(payload)}`;
}
// The fixture keeps a settlement line alongside the usage line so the
// WorkBuddy source is fully covered: only miaoshou is the "partial" source this
// step asserts, and a second partial source would make the summary ambiguous.
function creditLine(time, messageId) {
  return `[${time}] [Info] [pid=1] [ModelProvider] credit consumed source=workbuddy sessionId=c1 requestId=r-${messageId} messageId=${messageId} credit=0.01`;
}
function startServe(home, dbPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, 'serve', '--db', dbPath, '--port', '0', '--interval', '200', '--idle-interval', '500', '--json'], { env: { ...process.env, LENS_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`serve startup timeout: ${stderr || stdout}`)); }, 20000);
    child.stderr.on('data', (c) => { stderr += c; });
    child.stdout.on('data', (c) => {
      stdout += c;
      try {
        const hello = JSON.parse(stdout.trim());
        if (hello?.ok && hello.port) { clearTimeout(timer); resolve({ child, port: hello.port }); }
      } catch { /* wait for the complete banner */ }
    });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`serve exited early (${code}): ${stderr || stdout}`)); });
  });
}
function cdpTargets(port) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/json/list' }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } });
    }).on('error', reject);
  });
}

// ---- static audit (no Electron needed) -------------------------------------
const rendererDir = join(projectRoot, 'desktop', 'renderer');
const rendererFiles = ['renderer.js', 'dashboard.js'];
const offenders = [];
for (const file of rendererFiles) {
  const js = readFileSync(join(rendererDir, file), 'utf8');
  for (const [label, re] of [
    ['fetch(', /\bfetch\s*\(/],
    ['EventSource', /new\s+EventSource/],
    ['XMLHttpRequest', /XMLHttpRequest/],
    ['hardcoded loopback URL', /https?:\/\/(127\.0\.0\.1|localhost)/],
  ]) {
    if (re.test(js)) offenders.push(`${file}: ${label}`);
  }
}
const csp = ['index.html', 'dashboard.html'].map((f) => readFileSync(join(rendererDir, f), 'utf8'));
const cspNone = csp.every((html) => /connect-src 'none'/.test(html));
check('M20-1 renderers open no sockets (no fetch/SSE/XHR, CSP connect-src none)', offenders.length === 0 && cspNone, { offenders, cspNone });

const mainSrc = readFileSync(join(projectRoot, 'desktop', 'main.mjs'), 'utf8');
const preloadSrc = readFileSync(join(projectRoot, 'desktop', 'preload.cjs'), 'utf8');
check('M20-2 webSecurity restored on both windows, bridge exposed by preload',
  !/webSecurity:\s*false/.test(mainSrc)
  && (mainSrc.match(/webSecurity:\s*true/g) ?? []).length >= 2
  && preloadSrc.includes("'api-request'") && preloadSrc.includes("'server-frame'"), {
    webSecurityTrue: (mainSrc.match(/webSecurity:\s*true/g) ?? []).length,
    bridgeChannels: ['api-request', 'server-frame', 'stream-state'].filter((c) => preloadSrc.includes(c)),
  });

const blocked = [];
for (const payload of [
  { path: 'http://127.0.0.1:8787/snapshot' },
  { path: '/events' },
  { path: '/api/../secret' },
  { path: '/api/query', method: 'DELETE' },
  { path: '/snapshot', method: 'POST' },
]) {
  try { validateRequest(payload); } catch { blocked.push(payload.path); }
}
const trustedOk = isTrustedSenderUrl(pathToFileURL(join(rendererDir, 'dashboard.html')).href, rendererDir)
  && !isTrustedSenderUrl(pathToFileURL(join(projectRoot, 'other', 'desktop', 'renderer', 'dashboard.html')).href, rendererDir)
  && !isTrustedSenderUrl('https://evil.example/app.html', rendererDir);
check('M20-3 bridge whitelist blocks foreign paths/methods/senders', blocked.length === 5 && trustedOk, { blocked: blocked.length, trustedOk });

// ---- runtime ----------------------------------------------------------------
const home = mkdtempSync(join(tmpdir(), 'lens-m20-'));
const dbPath = join(home, 'custom', 'usage.db');
mkdirSync(dirname(dbPath), { recursive: true });
const logsDir = join(home, 'logs');
const miaoshouDir = join(home, 'miaoshou');
const doubaoSessionsDir = join(home, 'doubaowork-sessions');
const doubaoSystemDir = join(doubaoSessionsDir, 'session-ui', 'agents', 'agent-ui', 'system');
const logFile = join(logsDir, '2026-11-20', 'bridge-probe__m20.log');
mkdirSync(dirname(logFile), { recursive: true });
mkdirSync(miaoshouDir, { recursive: true });
mkdirSync(doubaoSystemDir, { recursive: true });
writeFileSync(logFile, [quaLine(nowStamp(), 'm20-seed'), creditLine(nowStamp(), 'm20-seed')].join('\n') + '\n', 'utf8');
writeFileSync(join(doubaoSystemDir, 'assignment.md'), '# Assignment\n- Agent ID: agent-ui\n- Role: main\n- Created: ' + new Date().toISOString() + '\n', 'utf8');
writeFileSync(join(doubaoSystemDir, 'trajectory.jsonl'), [
  JSON.stringify({ role: 'user', content: 'ui probe' }),
  JSON.stringify({ role: 'assistant', content: 'answer', tool_calls: [{ id: 'ui-call', type: 'function', function: { name: 'Bash', arguments: { command: 'echo ui' } } }] }),
  JSON.stringify({ role: 'tool', content: 'ui result' }),
].join('\n') + '\n', 'utf8');
const goodMiaoshou = new DatabaseSync(join(miaoshouDir, 'conversation-good.db'));
goodMiaoshou.exec(`
  CREATE TABLE chat_conversations (conversation_id TEXT, workspace_id TEXT, parent_conversation_id TEXT);
  CREATE TABLE chat_messages (conversation_id TEXT, seq INTEGER, message_id TEXT, updated_at_ms INTEGER, payload TEXT);
`);
goodMiaoshou.close();
const badMiaoshou = new DatabaseSync(join(miaoshouDir, 'conversation-bad.db'));
badMiaoshou.exec('CREATE TABLE chat_messages (wrong TEXT)');
badMiaoshou.close();
// Derived from the registry: a hardcoded disable list went stale when new
// adapters landed, letting real-machine scans starve the collector loop and
// push the synthetic workbuddy append past the M20-6 assertion window.
const disabled = Object.fromEntries(listAdapters().filter((id) => !['workbuddy', 'miaoshou', 'doubaowork'].includes(id)).map((id) => [id, { enabled: false }]));
writeFileSync(join(home, 'lens.config.json'), JSON.stringify({
  timezone: 'Asia/Shanghai',
  sources: {
    ...disabled,
    workbuddy: { enabled: true, logsDir },
    miaoshou: { enabled: true, dbDir: miaoshouDir },
    doubaowork: { enabled: true, sessionsDir: doubaoSessionsDir },
  },
}, null, 2), 'utf8');
const env = { LENS_HOME: home };

let serve = null;
let electron = null;
let replacementPid = null;
try {
  cli(['init', '--db', dbPath], env);
  const creditNow = new Date();
  const creditDb = new DatabaseSync(dbPath);
  creditDb.prepare(`INSERT INTO credit_event
    (source, event_id, session_id, turn_id, project_key, project_path, model_raw, model_display, provider,
     ts_utc, ts_local_day, credits, credit_unit, agent_role, status, token_quality, timing_quality, raw_ref, ingested_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('qoder', 'turn:m20:turn-1', 'm20-session', 'turn-1', 'm20-project', 'D:\\workspace\\m20',
      'dfmodel', 'dfmodel', 'qoder-cn', creditNow.toISOString(),
      new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(creditNow),
      12.49, 'qoder-credit', 'turn', 'completed', 'unknown', 'unknown', 'main.sqlite:chat_session_messages:m20',
      creditNow.toISOString(), creditNow.toISOString());
  creditDb.close();
  cli(['ingest', '--source', 'workbuddy', '--db', dbPath], env);
  cli(['ingest', '--source', 'doubaowork', '--db', dbPath], env);
  runBackup({ dbPath, backupsDir: join(home, 'backups') });
  runBackup({ dbPath, backupsDir: join(home, 'backups') });
  serve = await startServe(home, dbPath);
  let serveErr = '';
  serve.child.stderr.on('data', (chunk) => { serveErr += chunk.toString(); });
  const { port } = serve;
  authToken = readServeAuth(home, { port })?.token ?? null;
  if (!authToken) throw new Error('serve auth credential missing');
  writeFileSync(join(home, 'desktop-settings.json'), JSON.stringify({ autostart: false, clickThrough: false, port, portExplicit: true, onboardingDone: true }), 'utf8');

  const httpSnapshot = JSON.parse((await get(port, '/snapshot')).body);
  let electronOut = '';
  let electronErr = '';
  const electronEnv = { ...process.env, LENS_HOME: home };
  delete electronEnv.ELECTRON_RUN_AS_NODE;
  electron = spawn(electronPath, ['.', `--user-data-dir=${join(home, 'electron-profile')}`, '--remote-debugging-port=9224'], { cwd: projectRoot, env: electronEnv });
  electron.stdout.on('data', (c) => { electronOut += c; });
  electron.stderr.on('data', (c) => { electronErr += c; });
  const ready = await waitFor(() => electronOut.includes('desktop-ready'), 30000);
  await wait(2500);

  const targets = await cdpTargets(9224).catch(() => []);
  const dash = targets.find((t) => t.type === 'page' && t.url.includes('dashboard.html'));
  const float = targets.find((t) => t.type === 'page' && t.url.includes('index.html'));
  check('M20-4a Electron shell boots with both bridge windows', ready && Boolean(dash) && Boolean(float), { ready, targets: targets.length, dash: Boolean(dash), float: Boolean(float) });
  if (!dash || !float) throw new Error(`Electron targets missing: ${electronErr.slice(-500)}`);

  const openProbe = async (target) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    const exceptions = [];
    const warnings = [];
    const consoleErrors = [];
    // Bounded round-trips: a dead Electron must fail the run, not hang it
    // forever on an evaluate whose response will never arrive.
    const send = (method, params = {}) => new Promise((res) => {
      const mid = ++id;
      const timer = setTimeout(() => { pending.delete(mid); res(undefined); }, 15000);
      pending.set(mid, (value) => { clearTimeout(timer); res(value); });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg.result ?? msg.error); pending.delete(msg.id); }
      if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails?.exception?.description ?? 'exception');
      if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (/security warning/i.test(text)) warnings.push(text.slice(0, 200));
        if (msg.params.type === 'error') consoleErrors.push(text.slice(0, 200));
      }
      if (msg.method === 'Log.entryAdded' && /security warning/i.test(msg.params.entry?.text ?? '')) {
        warnings.push(msg.params.entry.text.slice(0, 200));
      }
    };
    await new Promise((res) => { ws.onopen = res; });
    ws.onclose = () => { for (const resolve of pending.values()) resolve(undefined); pending.clear(); };
    await send('Runtime.enable');
    await send('Log.enable');
    const evaluate = async (expression) => {
      const out = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (out?.exceptionDetails) exceptions.push(out.exceptionDetails.text ?? 'evaluate failed');
      return out?.result?.value;
    };
    return { evaluate, exceptions, warnings, consoleErrors, close: () => ws.close() };
  };

  const probe = await openProbe(dash);
  try {
    const { evaluate } = probe;
    const heroReady = await waitFor(async () => {
      const value = await evaluate(`document.getElementById('ov-hero-value')?.textContent ?? ''`);
      return Boolean(value) && value !== '—';
    }, 15000);
    const bridgeSnap = await evaluate(`window.lens.api('/snapshot')`);
    const bridgeTotal = bridgeSnap?.json?.today?.total?.total_tokens ?? null;
    const httpTotal = httpSnapshot?.today?.total?.total_tokens ?? null;
    check('M20-4b bridge read matches an independent HTTP snapshot', heroReady && bridgeSnap?.ok === true
      && bridgeTotal !== null && bridgeTotal === httpTotal && (bridgeSnap.json.today.total.requests ?? 0) > 0, {
      heroReady, bridgeOk: bridgeSnap?.ok, bridgeTotal, httpTotal,
    });

    await evaluate(`document.querySelector('[data-ovmetric="requests"]').click()`);
    const modelChartReady = await waitFor(async () => {
      const ready = await evaluate(`document.querySelector('#ov-model-chart canvas') !== null
        && (document.getElementById('ov-model-sub')?.textContent ?? '').includes('按请求数')`);
      return ready;
    }, 15000);
    const modelChart = await evaluate(`(() => {
      const el = document.getElementById('ov-model-chart');
      const option = typeof echarts !== 'undefined' && el ? echarts.getInstanceByDom(el)?.getOption() : null;
      return {
        sub: document.getElementById('ov-model-sub')?.textContent ?? '',
        livePanel: Boolean(document.getElementById('ov-live')),
        bars: option?.series?.[0]?.data?.length ?? 0,
        categories: option?.yAxis?.[0]?.data ?? [],
        values: option?.series?.[0]?.data?.map((item) => item.value) ?? [],
      };
    })()`);
    check('M20-4c overview renders the model-call chart in place of the live strip', modelChartReady
      && !modelChart?.livePanel && (modelChart?.bars ?? 0) > 0 && (modelChart?.categories?.length ?? 0) > 0, modelChart);

    await evaluate(`document.querySelector('[data-ovmetric="total_tokens"]').click()`);
    const tokenChartReady = await waitFor(async () => {
      const ready = await evaluate(`(document.getElementById('ov-model-sub')?.textContent ?? '').includes('按总 token')`);
      return ready;
    }, 15000);
    const tokenChart = await evaluate(`(() => {
      const el = document.getElementById('ov-model-chart');
      const option = typeof echarts !== 'undefined' && el ? echarts.getInstanceByDom(el)?.getOption() : null;
      return {
        sub: document.getElementById('ov-model-sub')?.textContent ?? '',
        values: option?.series?.[0]?.data?.map((item) => item.value) ?? [],
      };
    })()`);
    check('M20-4d overview model calls follow the requests/token metric switch', tokenChartReady
      && JSON.stringify(tokenChart?.values) !== JSON.stringify(modelChart?.values), {
      before: modelChart?.values,
      after: tokenChart?.values,
      sub: tokenChart?.sub,
    });

    const resizedChart = await evaluate(`(async () => {
      const el = document.getElementById('ov-source-chart');
      const view = document.getElementById('view-overview');
      showEmpty(el);
      view.classList.add('hidden');
      renderHBarChart(el, [{ source: 'qoder', requests: 42 }], { label: () => 'Qoder CN', value: (row) => row.requests });
      const hiddenWidth = echarts.getInstanceByDom(el).getWidth();
      syncNav();
      await new Promise((resolve) => setTimeout(resolve, 200));
      return {
        hiddenWidth,
        shownWidth: echarts.getInstanceByDom(el).getWidth(),
        clientWidth: el.clientWidth,
      };
    })()`);
    check('M20-4e charts initialized while hidden resize when their view becomes visible', resizedChart?.hiddenWidth < resizedChart?.shownWidth
      && resizedChart?.shownWidth === resizedChart?.clientWidth, resizedChart);
    await evaluate(`document.querySelector('[data-ovmetric="requests"]').click()`);

    await evaluate(`document.querySelector('.nav-item[data-view="collectors"]').click()`);
    const partialReady = await waitFor(async () => evaluate(`document.getElementById('view-collectors')?.innerText.includes('1 部分失败')`), 15000);
    const partialCard = await evaluate(`(() => {
      const card = [...document.querySelectorAll('#col-cards .card')].find((el) => el.querySelector('.k')?.textContent === '异常');
      return card ? { value: card.querySelector('.v')?.textContent, detail: card.querySelector('.s')?.textContent } : null;
    })()`);
    const partialSource = await evaluate(`document.querySelector('#col-grid .mgr-card.partial')?.textContent ?? ''`);
    const collectorApi = JSON.parse((await get(port, '/api/collectors')).body);
    check('M20-4f dashboard collector summary includes partial failures', partialReady
      && partialCard?.value === '1' && partialCard?.detail === '0 错误 · 1 部分失败 · 0 不可用'
      && partialSource.includes('部分失败') && partialSource.includes('库 1/2') && partialSource.includes('conversation-bad.db'), {
      partialReady, partialCard, partialSource,
      collector: collectorApi.summary?.collector,
      sources: collectorApi.collectors?.map((row) => ({ id: row.id, status: row.status, coverage: row.coverage, lastError: row.lastError })),
      serveErr: serveErr.slice(-500),
    });

    const riskUi = await evaluate(`(() => {
      const cards = [...document.querySelectorAll('#col-risks .risk-card')];
      return {
        count: cards.length,
        titles: cards.map((card) => card.querySelector('.risk-head strong')?.textContent ?? ''),
        hasBackupAction: Boolean(document.querySelector('#col-risks [data-action="backup"]')),
        sourceText: cards[1]?.textContent ?? '',
      };
    })()`);
    check('M20-4f2 collectors view renders backup and source-window risk cards', riskUi?.count === 2
      && riskUi.titles.includes('备份未开启') && riskUi.titles.includes('源日志窗口有限')
      && riskUi.hasBackupAction === true && riskUi.sourceText.includes('已入库历史'), riskUi);

    const restoreUi = await evaluate(`(async () => {
      const list = await window.lens.listRestoreSnapshots();
      const select = document.getElementById('restore-snapshot');
      if (!list?.ok || !list.snapshots?.length) return { list };
      select.value = list.snapshots[0].path;
      document.getElementById('restore-preview').click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      return {
        list,
        note: document.getElementById('restore-preview-note')?.textContent ?? '',
        details: document.getElementById('restore-preview-details')?.textContent ?? '',
      };
    })()`);
    check('M20-4f4 restore preview wizard inspects a snapshot without applying it', restoreUi?.list?.ok === true
      && restoreUi.list.snapshots.length > 0
      && restoreUi.details.includes('完整性') && restoreUi.details.includes('快照 schema')
      && (restoreUi.note.includes('预览完成') || restoreUi.note.includes('serve 正在运行')), restoreUi);

    const staleDb = new DatabaseSync(dbPath);
    staleDb.exec('PRAGMA busy_timeout = 5000');
    staleDb.prepare("UPDATE source_state SET last_ok_at = ? WHERE source = 'miaoshou'")
      .run(new Date(Date.now() - 8 * 86400000).toISOString());
    staleDb.exec(`CREATE TRIGGER keep_miaoshou_stale BEFORE UPDATE OF last_ok_at ON source_state
      WHEN OLD.source = 'miaoshou' BEGIN SELECT RAISE(IGNORE); END`);
    staleDb.close();
    // The test window is hidden, and D158 deliberately suspends automatic
    // refresh for invisible windows. Drive the repaint explicitly instead.
    const staleReady = await waitFor(async () => {
      await evaluate(`document.querySelector('.nav-item[data-view="collectors"]').click()`);
      await wait(800);
      return evaluate(`Boolean(document.querySelector('#col-grid .mgr-card.stale'))`);
    }, 15000);
    const staleText = await evaluate(`document.querySelector('#col-grid .mgr-card.stale')?.textContent ?? ''`);
    check('M20-4f3 stale source is highlighted in the collectors grid', staleReady
      && staleText.includes('停滞') && staleText.includes('miaoshou'), { staleReady, staleText });

    const creditUi = await evaluate(`(async () => {
      document.querySelector('.nav-item[data-view="credits"]').click();
      await new Promise((resolve) => setTimeout(resolve, 900));
      const response = await window.lens.api('/api/credits?range=all&rows=1&source=qoder');
      return {
        text: document.getElementById('view-credits')?.innerText ?? '',
        rows: document.querySelectorAll('#credits-table tbody tr').length,
        response,
      };
    })()`);
    check('M20-4g credits view renders Qoder turn charges through the bridge', creditUi?.response?.ok === true
      && creditUi.response.json.summary.credits === 12.49
      && Object.keys(creditUi.response.json.summary.credits_by_unit ?? {}).join(',') === 'qoder-credit'
      // Today's summary only counts the settled unit: the seed's WorkBuddy usage
      // (0.01 credit) is left settled below the surface, so `today` stays Qoder-only.
      && Object.keys(creditUi.response.json.summary.today_credits_by_unit ?? {}).join(',') === 'qoder-credit'
      && creditUi.response.json.summary.requests === 0
      && creditUi.rows === 2
      && creditUi.text.includes('轮次实扣')
      && creditUi.text.includes('qoder-credit 12.49'), creditUi);

    // M20-5: mutating POST goes through the same bridge and reaches serve.
    const muteOn = await evaluate(`window.lens.api('/api/alerts/mute', { method: 'POST', body: { muted: true } })`);
    const mutedState = JSON.parse((await get(port, '/api/alerts')).body).muted;
    const muteOff = await evaluate(`window.lens.api('/api/alerts/mute', { method: 'POST', body: { muted: false } })`);
    const unmutedState = JSON.parse((await get(port, '/api/alerts')).body).muted;
    check('M20-5 bridge POST reaches serve and persists', muteOn?.ok === true && mutedState === true
      && muteOff?.ok === true && unmutedState === false, { muteOn: muteOn?.status, mutedState, muteOff: muteOff?.status, unmutedState });

    // M20-6: the main-process SSE stream is fanned out to the renderer as IPC.
    await evaluate(`window.__m20Frames = []; window.lens.onServerFrame((f) => window.__m20Frames.push(f));`);
    appendFileSync(logFile, [quaLine(nowStamp(), 'm20-live'), creditLine(nowStamp(), 'm20-live')].join('\n') + '\n', 'utf8');
    const gotFrame = await waitFor(async () => {
      const frames = await evaluate(`window.__m20Frames.map((f) => f.event)`);
      return Array.isArray(frames) && frames.includes('usage');
    }, 12000);
    const frames = await evaluate(`window.__m20Frames.map((f) => f.event)`);
    const streamState = await evaluate(`window.lens.getStreamState()`);
    check('M20-6 live SSE frames arrive over the IPC bridge (renderer opens none)', gotFrame
      && streamState?.connected === true, { gotFrame, frames: frames ?? [], streamState });

    // Regression sweep: every sidebar view and every merged-page face renders
    // without a renderer exception.
    const navViews = await evaluate(`[...document.querySelectorAll('.nav-item')].map((b) => b.dataset.view)`);
    const faceChips = await evaluate(`({
      time: [...document.querySelectorAll('[data-ttab]')].map((b) => b.dataset.ttab),
      dist: [...document.querySelectorAll('[data-distdim]')].map((b) => b.dataset.distdim),
      quality: [...document.querySelectorAll('[data-qtab]')].map((b) => b.dataset.qtab),
    })`);
    const chipAttr = { time: 'ttab', dist: 'distdim', quality: 'qtab' };
    const viewReport = {};
    const exceptionsBefore = probe.exceptions.length;
    for (const view of navViews ?? []) {
      await evaluate(`document.querySelector('.nav-item[data-view="${view}"]').click()`);
      await wait(700);
      const faces = faceChips?.[view] ?? [null];
      for (const face of faces) {
        if (face) {
          await evaluate(`document.querySelector('[data-${chipAttr[view]}="${face}"]').click()`);
          await wait(700);
        }
        const key = face ? `${view}:${face}` : view;
        viewReport[key] = await evaluate(`(() => {
          const section = document.getElementById('view-${view}');
          return section ? {
            text: section.innerText.trim().length,
            height: Math.round(section.getBoundingClientRect().height),
            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          } : null;
        })()`);
      }
    }
    const renderedViews = Object.values(viewReport).filter((v) => v && v.text > 0 && v.height > 0).length;
    const renderHealth = assertRenderHealth({ viewReport, exceptionsBefore, exceptions: probe.exceptions, consoleErrors: probe.consoleErrors });
    check('M20-7 all nav views and merged faces render through the bridge (11 views + faces)', (navViews?.length ?? 0) === 11
      && renderHealth.ok, {
      navViews: navViews?.length, renderedViews, report: viewReport, exceptions: probe.exceptions.slice(-3),
      consoleErrors: probe.consoleErrors.slice(-3), renderHealth,
    });
    await evaluate(`document.querySelector('.nav-item[data-view="projects"]').click()`);
    await wait(700);
    const projectUi = await evaluate(`({
      text: document.getElementById('view-projects')?.innerText ?? '',
      options: document.querySelectorAll('#project-archive-select option').length,
      memory: document.getElementById('project-memory')?.textContent ?? '',
    })`);
    check('M20-7a project archive renders exact-key usage, recap and unavailable memory states', projectUi?.options >= 1
      && projectUi.text.includes('用量与成本') && projectUi.text.includes('复盘摘要')
      && projectUi.memory.includes('记忆源未接入'), projectUi);
    await evaluate(`document.querySelector('.nav-item[data-view="dist"]').click()`);
    await evaluate(`document.querySelector('[data-distdim="source"]').click()`);
    await wait(700);
    const activityUi = await evaluate(`({
      text: document.getElementById('source-table')?.innerText ?? '',
      composition: document.getElementById('comp-table')?.innerText ?? '',
      rows: document.querySelectorAll('#source-table tbody tr').length,
    })`);
    check('M20-7b DoubaoWork estimates merge into existing source/composition reports without a standalone menu', activityUi?.text.includes('豆包工作')
      && activityUi.text.includes('活动粗估') && activityUi.composition.includes('活动粗估') && activityUi.rows >= 1, activityUi);
    appendFileSync(join(doubaoSystemDir, 'trajectory.jsonl'), JSON.stringify({ role: 'user', content: 'refresh delta probe' }) + '\n', 'utf8');
    // Same reason as M20-4f3: hidden windows do not auto-refresh, so each
    // attempt clicks overview to force the repaint; the first tick that lands
    // after the collector reads the new line reports +1.
    const deltaReady = await waitFor(async () => {
      await evaluate(`document.querySelector('.nav-item[data-view="overview"]').click()`);
      await wait(800);
      const note = await evaluate(`document.getElementById('filter-note')?.textContent ?? ''`);
      return note.includes('豆包粗估') && note.includes('本次刷新 +1 条');
    }, 15000);
    await wait(300);
    const deltaUi = await evaluate(`document.getElementById('filter-note')?.textContent ?? ''`);
    check('M20-7c overview shows the activity increment on the next refresh', deltaReady
      && deltaUi.includes('豆包粗估')
      && deltaUi.includes('本次刷新 +1 条'), deltaUi);
    await evaluate(`document.querySelector('.nav-item[data-view="time"]').click()`);
    await evaluate(`document.querySelector('[data-ttab="trend"]').click()`);
    await wait(700);
    const timeActivity = await evaluate(`document.getElementById('view-time')?.innerText ?? ''`);
    await evaluate(`document.querySelector('.nav-item[data-view="dist"]').click()`);
    await evaluate(`document.querySelector('[data-distdim="agent"]').click()`);
    await wait(700);
    const agentActivity = await evaluate(`document.getElementById('agent-table')?.innerText ?? ''`);
    check('M20-7d time and agent reports label activity estimates as non-billable', timeActivity.includes('含活动粗估')
      && timeActivity.includes('非账单') && agentActivity.includes('活动粗估'), { timeActivity, agentActivity });
  } finally {
    probe.close();
  }

  const floatProbe = await openProbe(float);
  try {
    const value = await floatProbe.evaluate(`document.getElementById('th-value')?.textContent ?? ''`);
    const status = await floatProbe.evaluate(`document.getElementById('status')?.textContent ?? ''`);
    const floatPartial = await floatProbe.evaluate(`(async () => {
      const response = await window.lens.api('/api/collectors');
      renderCollectors(response.json);
      return document.getElementById('col-summary')?.textContent ?? '';
    })()`);
    check('M20-8a float collector summary includes partial failures', floatPartial.includes('1 部分失败'), { floatPartial });
    check('M20-8 float renders live data and no security warnings/exceptions appear', value && value !== '—'
      && (status === '活跃' || status === '空闲')
      && floatProbe.exceptions.length === 0 && floatProbe.warnings.length === 0
      && !/Security Warning|webSecurity/i.test(electronErr), {
      value, status, exceptions: floatProbe.exceptions.slice(-3), warnings: floatProbe.warnings,
      stderrSecurity: /Security Warning|webSecurity/i.test(electronErr),
    });
  } finally {
    floatProbe.close();
  }

  // M20-9: exactly one SSE client — the main process. Renderers hold none.
  const health = JSON.parse((await get(port, '/health')).body);
  check('M20-9 serve keeps one SSE client (main process) on loopback only', health.clients === 1 && health.ok === true, { clients: health.clients });

  const restoreProbe = await openProbe(dash);
  try {
    const { evaluate } = restoreProbe;
    const list = await evaluate(`window.lens.listRestoreSnapshots()`);
    const snapshotPath = list?.snapshots?.[0]?.path ?? null;
    const otherSnapshotPath = list?.snapshots?.[1]?.path ?? snapshotPath;
    const firstPreview = await evaluate(`window.lens.previewRestore(${JSON.stringify(snapshotPath)})`);
    const mismatch = await evaluate(`window.lens.applyRestore(${JSON.stringify({ snapshotPath: otherSnapshotPath, previewToken: firstPreview?.previewToken, confirm: true })})`);
    check('M20-10a restore apply binds the preview to one snapshot and target', mismatch?.ok === false && mismatch.code === 'invalid_restore_preview', mismatch);

    const onlinePreview = await evaluate(`window.lens.previewRestore(${JSON.stringify(snapshotPath)})`);
    const online = await evaluate(`window.lens.applyRestore(${JSON.stringify({ snapshotPath, previewToken: onlinePreview?.previewToken, confirm: true })})`);
    check('M20-10a2 restore apply refuses while serve is online', online?.ok === false && online.code === 'serve_running', online);

    const stoppedForLock = await evaluate(`window.lens.stopServe()`);
    const concurrentPreview = await evaluate(`window.lens.previewRestore(${JSON.stringify(snapshotPath)})`);
    writeFileSync(`${dbPath}.restore.lock`, String(process.pid));
    const concurrent = await evaluate(`window.lens.applyRestore(${JSON.stringify({ snapshotPath, previewToken: concurrentPreview?.previewToken, confirm: true })})`);
    rmSync(`${dbPath}.restore.lock`, { force: true });
    check('M20-10a3 restore apply refuses a concurrent restore lock', stoppedForLock?.ok === true
      && concurrent?.ok === false && concurrent.code === 'restore_in_progress', concurrent);

    await evaluate(`document.getElementById('restore-stop').click()`);
    const stoppedReady = await waitFor(async () => evaluate(`document.getElementById('restore-preview-note')?.textContent.includes('预览完成')`), 15000);
    await evaluate(`(() => { const box = document.getElementById('restore-confirm'); box.checked = true; box.dispatchEvent(new Event('change')); })()`);
    await evaluate(`document.getElementById('restore-apply').click()`);
    const appliedReady = await waitFor(async () => evaluate(`document.getElementById('restore-preview-note')?.textContent.includes('恢复完成')`), 15000);
    const restoreUi = await evaluate(`(() => ({
      note: document.getElementById('restore-preview-note')?.textContent ?? '',
      details: document.getElementById('restore-preview-details')?.textContent ?? '',
      safetyPath: [...document.querySelectorAll('#restore-preview-details .kv-item')].find((el) => el.querySelector('.k')?.textContent === '恢复前安全快照')?.querySelector('.v')?.textContent ?? '',
      rollbackVisible: !document.getElementById('restore-rollback')?.hidden,
      restartVisible: !document.getElementById('restore-restart')?.hidden,
    }))()`);
    const backupDb = new DatabaseSync(snapshotPath, { readOnly: true });
    const expectedRows = backupDb.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n;
    backupDb.close();
    const restoredDb = new DatabaseSync(dbPath, { readOnly: true });
    const restoredRows = restoredDb.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n;
    restoredDb.close();
    check('M20-10b desktop restore applies, verifies and keeps a safety snapshot', stoppedReady && appliedReady
      && restoreUi.note.includes('恢复完成') && restoreUi.details.includes('已复核')
      && restoreUi.rollbackVisible && restoreUi.restartVisible
      && existsSync(restoreUi.safetyPath) && restoredRows === expectedRows, { ...restoreUi, expectedRows, restoredRows });

    const safetyDb = new DatabaseSync(restoreUi.safetyPath, { readOnly: true });
    const preRestoreRows = safetyDb.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n;
    safetyDb.close();
    await evaluate(`document.getElementById('restore-rollback').click()`);
    const rollbackStarted = await evaluate(`document.getElementById('restore-preview-note')?.textContent.includes('正在停止服务')`);
    const rolledBackReady = await waitFor(async () => evaluate(`(() => {
      const path = [...document.querySelectorAll('#restore-preview-details .kv-item')].find((el) => el.querySelector('.k')?.textContent === '恢复前安全快照')?.querySelector('.v')?.textContent ?? '';
      return document.getElementById('restore-preview-note')?.textContent.includes('恢复完成') && path && path !== ${JSON.stringify(restoreUi.safetyPath)};
    })()`), 15000);
    const rolledBackDb = new DatabaseSync(dbPath, { readOnly: true });
    const rolledBackRows = rolledBackDb.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n;
    rolledBackDb.close();
    check('M20-10b2 desktop rollback restores the pre-restore safety snapshot', rollbackStarted && rolledBackReady
      && rolledBackRows === preRestoreRows, { rollbackStarted, preRestoreRows, rolledBackRows });

    const restarted = await evaluate(`window.lens.restartServe()`);
    replacementPid = restarted?.pid ?? null;
    const restartedAuth = readServeAuth(home, { port: restarted?.port });
    check('M20-10c service restarts after a successful restore', restarted?.ok === true && restarted.started === true
      && restartedAuth?.dbPath === dbPath, { ...restarted, restartedDbPath: restartedAuth?.dbPath ?? null });
  } finally {
    restoreProbe.close();
  }
} finally {
  if (electron && electron.pid) killTree(electron.pid);
  if (serve && serve.child?.pid) killTree(serve.child.pid);
  if (replacementPid) killTree(replacementPid);
  await wait(400);
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Windows may briefly lock SQLite WAL files; leftover temp dir is harmless.
  }
}

const failed = results.filter((result) => !result.pass);
process.stdout.write(`${JSON.stringify({ ok: failed.length === 0, results }, null, 2)}\n`);
process.exit(failed.length === 0 ? 0 : 1);
