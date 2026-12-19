import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import electronPath from 'electron';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { writeServeAuth } from '../src/realtime/auth-token.mjs';
import { RingBuffer } from '../src/realtime/ring-buffer.mjs';
import { createRealtimeServer } from '../src/realtime/server.mjs';
import { TEST_AUTH_TOKEN, makeTempHome } from './helpers.mjs';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function cdpTargets(port) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/json/list' }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    }).on('error', reject);
  });
}

async function openCdp(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const responses = [];
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message.result ?? message.error);
      pending.delete(message.id);
    }
    if (message.method === 'Network.responseReceived' && message.params.response.url.includes('evil.example')) {
      responses.push(message.params.response);
    }
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const messageId = ++id;
    const timer = setTimeout(() => { pending.delete(messageId); resolve(undefined); }, 10000);
    pending.set(messageId, (value) => { clearTimeout(timer); resolve(value); });
    ws.send(JSON.stringify({ id: messageId, method, params }));
  });
  return { ws, send, responses };
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('D35 a real browser DNS-rebinding style request is rejected by Host/Origin guard', async () => {
  const home = makeTempHome();
  const db = openDatabase(home.dbPath);
  const server = createRealtimeServer({
    dbPath: home.dbPath, db, authToken: TEST_AUTH_TOKEN,
    config: { timezone: 'Asia/Shanghai', sources: {}, alerts: {} },
    ring: new RingBuffer(10), port: 0,
  });
  let electron = null;
  let probe = null;
  try {
    const port = await server.listen();
    writeServeAuth(home.dir, { version: 1, port, token: TEST_AUTH_TOKEN, bootId: 'dns-test', pid: process.pid });
    writeFileSync(join(home.dir, 'desktop-settings.json'), JSON.stringify({ autostart: false, clickThrough: true, port, onboardingDone: true }), 'utf8');
    writeFileSync(join(home.dir, 'probe.html'), '<!doctype html><title>dns rebinding probe</title>', 'utf8');
    const cdpPort = await freePort();
    const electronEnv = { ...process.env, LENS_HOME: home.dir };
    // Inside an Electron-based host ELECTRON_RUN_AS_NODE=1 is inherited and
    // Electron would boot as plain Node, so main.mjs cannot import 'electron'.
    delete electronEnv.ELECTRON_RUN_AS_NODE;
    electron = spawn(electronPath, ['.', `--user-data-dir=${join(home.dir, 'electron-profile')}`, `--remote-debugging-port=${cdpPort}`, '--host-resolver-rules=MAP evil.example 127.0.0.1'], {
      cwd: projectRoot, env: electronEnv, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    electron.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    const deadline = Date.now() + 30000;
    let target = null;
    while (!target && Date.now() < deadline) {
      const targets = await cdpTargets(cdpPort).catch(() => []);
      target = targets.find((item) => item.type === 'page' && item.url.includes('dashboard.html'));
      if (!target) await wait(100);
    }
    assert.ok(target, `dashboard target missing: ${stderr.slice(-500)}`);
    probe = await openCdp(target);
    await probe.send('Network.enable');
    await probe.send('Page.navigate', { url: pathToFileURL(join(home.dir, 'probe.html')).href });
    const readyDeadline = Date.now() + 5000;
    while (Date.now() < readyDeadline) {
      const state = await probe.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
      if (state?.result?.value === 'complete') break;
      await wait(50);
    }
    await probe.send('Runtime.evaluate', {
      expression: `fetch('http://evil.example:${port}/api/query', { mode: 'cors' }).catch(() => {}); true`,
      returnByValue: true,
    });
    const responseDeadline = Date.now() + 5000;
    while (!probe.responses.some((response) => response.status === 403) && Date.now() < responseDeadline) await wait(100);
    assert.ok(probe.responses.some((response) => response.status === 403), JSON.stringify(probe.responses));
    assert.ok(probe.responses.every((response) => !response.url.includes(TEST_AUTH_TOKEN)));

    const iframePage = join(home.dir, 'iframe.html');
    writeFileSync(iframePage, `<!doctype html><title>frame probe</title><iframe src="http://127.0.0.1:${port}/report"></iframe>`, 'utf8');
    await probe.send('Page.enable');
    await probe.send('Page.navigate', { url: pathToFileURL(iframePage).href });
    const frameDeadline = Date.now() + 5000;
    let frameTree;
    while (Date.now() < frameDeadline) {
      frameTree = await probe.send('Page.getFrameTree');
      const frames = [];
      const visit = (frame) => { frames.push(frame.frame); for (const child of frame.childFrames ?? []) visit(child); };
      visit(frameTree.frameTree);
      if (!frames.some((frame) => frame.url === `http://127.0.0.1:${port}/report`)) break;
      await wait(50);
    }
    const frames = [];
    const visit = (frame) => { frames.push(frame.frame); for (const child of frame.childFrames ?? []) visit(child); };
    visit(frameTree.frameTree);
    assert.ok(!frames.some((frame) => frame.url === `http://127.0.0.1:${port}/report`), JSON.stringify(frameTree));
  } finally {
    probe?.ws.close();
    if (electron && electron.exitCode === null) {
      if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(electron.pid)], { stdio: 'ignore' });
      else electron.kill('SIGKILL');
      await new Promise((resolve) => electron.once('exit', resolve));
    }
    await server.close();
    closeDatabase(db);
    home.cleanup();
  }
});
