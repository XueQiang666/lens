// Restart the background `lens serve` from the desktop shell.
//
// The desktop stays a *client*: it never owns the collector and never writes to
// the database. A restart is a one-shot action — find the listener on the
// configured port, prove it is really `cli.mjs serve` (so a foreign process on
// 8787 is never killed), stop it, spawn a detached replacement, and wait for
// /health before reporting success.
//
// All IO is injected so the policy can be unit tested without touching a real
// process or socket. Failures are returned, never thrown: the renderer shows
// the reason next to the button instead of an IPC rejection.
import { execFile, spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_PORT = 8787;
export const START_TIMEOUT_MS = 20000;
export const STOP_TIMEOUT_MS = 6000;

// netstat -ano rows look like:
//   TCP    127.0.0.1:8787    0.0.0.0:0    LISTENING    35932
export function parseNetstatListeners(output, port) {
  const pids = new Set();
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    const [proto, local, , state, pid] = cols;
    if (proto.toUpperCase() !== 'TCP') continue;
    if (state.toUpperCase() !== 'LISTENING') continue;
    if (!local.endsWith(`:${port}`)) continue;
    if (!/^\d+$/.test(pid)) continue;
    pids.add(Number(pid));
  }
  return [...pids];
}

// `lsof -nP -iTCP:8787 -sTCP:LISTEN -t` prints one pid per line.
export function parseLsofPids(output) {
  return String(output ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+$/.test(line))
    .map(Number);
}

// The kill guard: both the script name and the subcommand must match, so
// `node --test`, another app on the same port, or a stray editor is refused.
export function isLensServeCommandLine(commandLine, { cliEntry = null } = {}) {
  if (typeof commandLine !== 'string' || commandLine.length === 0) return false;
  const tokens = tokenizeCommandLine(commandLine);
  const index = tokens.findIndex((token) => /(?:^|[\\/])cli\.mjs$/i.test(token));
  if (index < 0 || tokens[index + 1]?.toLowerCase() !== 'serve') return false;
  if (cliEntry && path.resolve(tokens[index]) !== path.resolve(cliEntry)) return false;
  return true;
}

export function resolveCliEntry({ packaged = false, appPath, resourcesPath }) {
  if (!packaged) return path.join(appPath ?? process.cwd(), 'src', 'cli.mjs');
  return path.join(resourcesPath ?? process.resourcesPath, 'app.asar.unpacked', 'src', 'cli.mjs');
}

function execText(file, args, io, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve('');
    }, timeoutMs);
    io.exec(file, args, (error, stdout) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(error ? '' : String(stdout ?? ''));
    });
  });
}

function httpJson(port, pathname, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        try {
          resolve({ ok: res.statusCode === 200, json: JSON.parse(text) });
        } catch {
          resolve({ ok: false, json: null });
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({ ok: false, json: null }));
  });
}

function portOpen(port, timeoutMs = 600) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (open) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const defaultIo = {
  platform: process.platform,
  exec: execFile,
  kill: (pid) => process.kill(pid),
  spawn: (bin, args, options) => spawn(bin, args, options),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  requestHealth: (port) => httpJson(port, '/health', 1200),
  portOpen: (port) => portOpen(port),
};

async function findListenerPids(port, io) {
  if (io.platform === 'win32') {
    const output = await execText('netstat', ['-ano', '-p', 'tcp'], io);
    return parseNetstatListeners(output, port);
  }
  const output = await execText('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], io);
  return parseLsofPids(output);
}

async function commandLineOf(pid, io) {
  if (io.platform === 'win32') {
    const script = `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`;
    return (await execText('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], io)).trim();
  }
  return (await execText('ps', ['-p', String(pid), '-o', 'command='], io)).trim();
}

// A-7（审计 2026-11-22）：重启原先只带 --port，手工 `serve --db/--config` 起的
// 进程会被换成默认库，重启后数据"消失"观感。从旧进程命令行回读这些参数，
// 重启时原样带上（命令行解析从 commandLineOf 已有数据出发，不加新探测面）。
const RESTART_CARRIED_FLAGS = ['--db', '--config'];

export function tokenizeCommandLine(line) {
  const tokens = [];
  for (const match of String(line ?? '').matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

export function carriedServeFlags(commandLine) {
  const tokens = tokenizeCommandLine(commandLine);
  const flags = {};
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const eqIndex = token.indexOf('=');
    const name = token.startsWith('--') && eqIndex > 0 ? token.slice(0, eqIndex) : token;
    if (!RESTART_CARRIED_FLAGS.includes(name)) continue;
    if (eqIndex > 0) flags[name] = token.slice(eqIndex + 1);
    else if (index + 1 < tokens.length && !tokens[index + 1].startsWith('--')) flags[name] = tokens[index + 1];
  }
  return flags;
}

async function waitStopped(port, io, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await io.portOpen(port))) return true;
    await io.sleep(150);
  }
  return false;
}

async function waitHealthy(port, io, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await io.requestHealth(port);
    if (health.ok && health.json?.ok === true) return { ok: true };
    await io.sleep(250);
  }
  return { ok: false, error: `新进程在 ${Math.round(timeoutMs / 1000)} 秒内没有就绪` };
}

let inFlight = null;

/**
 * Cold start: make sure a collector is answering, without disturbing one that
 * already works. A healthy `cli.mjs serve` on the port is left running, an
 * absent or stalled one is (re)started, and a foreign listener is only reported
 * — never killed. Returns the restart shape plus `alreadyRunning`.
 */
export function ensureServe(options = {}) {
  if (!inFlight) {
    inFlight = doEnsure(options).finally(() => { inFlight = null; });
  }
  return inFlight;
}

async function doEnsure(options) {
  const startedAt = Date.now();
  const io = options.io ?? defaultIo;
  const port = Number(options.port ?? DEFAULT_PORT);
  const base = { port, pid: null, previousPid: null, started: false };
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ...base, ok: false, error: `端口无效：${port}` };
  }
  const cliEntry = resolveCliEntry(options);
  let pids = [];
  try {
    pids = await findListenerPids(port, io);
  } catch {
    pids = [];
  }
  for (const pid of pids) {
    const commandLine = await commandLineOf(pid, io);
    if (!isLensServeCommandLine(commandLine, { cliEntry })) {
      return {
        ...base,
        ok: false,
        previousPid: pid,
        elapsedMs: Date.now() - startedAt,
        error: `端口 ${port} 被其他进程占用（PID ${pid}），已拒绝结束`,
      };
    }
    const health = await io.requestHealth(port);
    if (health.ok && health.json?.ok === true) {
      return { ...base, ok: true, pid, previousPid: pid, alreadyRunning: true, elapsedMs: Date.now() - startedAt };
    }
  }
  // Nothing listening, or our own serve stopped answering: the restart path
  // kills only what it proved to be a lens serve, so a stalled leftover is safe
  // to replace.
  const result = await doRestart(options);
  return { ...result, alreadyRunning: false };
}

export function stopServe(options = {}) {
  if (!inFlight) {
    inFlight = doStop(options).finally(() => { inFlight = null; });
  }
  return inFlight;
}

async function doStop(options) {
  const startedAt = Date.now();
  const io = options.io ?? defaultIo;
  const port = Number(options.port ?? DEFAULT_PORT);
  const stopTimeoutMs = Number(options.stopTimeoutMs ?? STOP_TIMEOUT_MS);
  const cliEntry = options.cliEntry ?? null;
  const base = { ok: false, port, previousPid: null, stopped: false };
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ...base, error: `端口无效：${port}` };
  }
  let previousPids = [];
  try {
    previousPids = await findListenerPids(port, io);
  } catch {
    previousPids = [];
  }
  let carriedFlags = {};
  for (const pid of previousPids) {
    let commandLine = '';
    try {
      commandLine = await commandLineOf(pid, io);
    } catch {
      commandLine = '';
    }
    if (!isLensServeCommandLine(commandLine, { cliEntry })) {
      return { ...base, previousPid: pid, error: `端口 ${port} 被其他进程占用（PID ${pid}），已拒绝结束` };
    }
    carriedFlags = { ...carriedFlags, ...carriedServeFlags(commandLine) };
  }
  for (const pid of previousPids) {
    try {
      io.kill(pid);
    } catch (error) {
      return { ...base, previousPid: pid, error: `无法结束 PID ${pid}：${String(error?.message ?? error)}` };
    }
  }
  if (previousPids.length > 0) {
    const stopped = await waitStopped(port, io, stopTimeoutMs);
    if (!stopped) {
      return { ...base, previousPid: previousPids[0], error: `旧进程未在 ${Math.round(stopTimeoutMs / 1000)} 秒内释放端口 ${port}` };
    }
  }
  return {
    ...base,
    ok: true,
    previousPid: previousPids[0] ?? null,
    stopped: previousPids.length > 0,
    carriedFlags,
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * Stop the current listener (if any) and start a fresh detached serve.
 * Returns { ok, port, pid, previousPid, started, elapsedMs, error }.
 */
export function restartServe(options = {}) {
  // One restart at a time: a double click would otherwise kill the instance it
  // just spawned.
  if (!inFlight) {
    inFlight = doRestart(options).finally(() => { inFlight = null; });
  }
  return inFlight;
}

async function doRestart(options) {
  const startedAt = Date.now();
  const io = options.io ?? defaultIo;
  const port = Number(options.port ?? DEFAULT_PORT);
  // M40 免系统 Node：桌面默认传内置 runtime（process.execPath + ELECTRON_RUN_AS_NODE=1），
  // LENS_NODE 显式指定系统 node 时优先。runtimeEnv 由调用方给定并原样并入 spawn env。
  const nodeBinary = options.nodeBinary ?? process.env.LENS_NODE ?? 'node';
  const runtimeEnv = options.runtimeEnv ?? null;
  const startTimeoutMs = Number(options.startTimeoutMs ?? START_TIMEOUT_MS);
  const stopTimeoutMs = Number(options.stopTimeoutMs ?? STOP_TIMEOUT_MS);
  const base = { port, pid: null, previousPid: null, started: false };
  const cliEntry = resolveCliEntry(options);

  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return { ...base, ok: false, error: `端口无效：${port}` };
  }

  let previousPids = [];
  try {
    previousPids = await findListenerPids(port, io);
  } catch {
    previousPids = [];
  }

  let carriedFlags = { ...(options.carriedFlags ?? {}) };
  for (const pid of previousPids) {
    let commandLine = '';
    try {
      commandLine = await commandLineOf(pid, io);
    } catch {
      commandLine = '';
    }
    if (!isLensServeCommandLine(commandLine, { cliEntry })) {
      return {
        ...base,
        ok: false,
        previousPid: pid,
        elapsedMs: Date.now() - startedAt,
        error: `端口 ${port} 被其他进程占用（PID ${pid}），已拒绝结束`,
      };
    }
    // A-7：记下旧 serve 的携带参数（--db/--config），重启原样带上
    carriedFlags = { ...carriedFlags, ...carriedServeFlags(commandLine) };
  }

  for (const pid of previousPids) {
    try {
      io.kill(pid);
    } catch (error) {
      return { ...base, ok: false, previousPid: pid, elapsedMs: Date.now() - startedAt, error: `无法结束 PID ${pid}：${String(error?.message ?? error)}` };
    }
  }

  if (previousPids.length > 0) {
    const stopped = await waitStopped(port, io, stopTimeoutMs);
    if (!stopped) {
      return { ...base, ok: false, previousPid: previousPids[0], elapsedMs: Date.now() - startedAt, error: `旧进程未在 ${Math.round(stopTimeoutMs / 1000)} 秒内释放端口 ${port}` };
    }
  }

  const entry = cliEntry;
  const spawnArgs = [entry, 'serve', '--port', String(port)];
  for (const flag of RESTART_CARRIED_FLAGS) {
    if (carriedFlags[flag]) spawnArgs.push(flag, carriedFlags[flag]);
  }
  // The child is detached with its streams unshared, so a crash before the
  // first /health answer leaves nothing behind. Append stdout/stderr to the
  // caller's log file instead — "the collector did not start" needs evidence.
  let logFd = null;
  let stdio = 'ignore';
  if (typeof options.logFile === 'string' && options.logFile) {
    try {
      logFd = openSync(options.logFile, 'a');
      stdio = ['ignore', logFd, logFd];
    } catch {
      stdio = 'ignore';
    }
  }
  const child = io.spawn(nodeBinary, spawnArgs, {
    cwd: os.homedir(),
    detached: true,
    windowsHide: true,
    stdio,
    env: runtimeEnv ? { ...process.env, ...runtimeEnv } : process.env,
  });
  if (logFd !== null) {
    // The child holds its own duplicate after spawn; the parent's is done.
    try { closeSync(logFd); } catch { /* already closed */ }
  }

  // ENOENT arrives asynchronously; surface it as a readable reason instead of
  // letting the health wait time out with a generic message. A child without a
  // pid never started at all, so it can never be reported as a healthy restart.
  let spawnError = null;
  const spawnFailure = new Promise((resolve) => {
    child.once?.('error', (error) => {
      spawnError = String(error?.message ?? error);
      resolve(spawnError);
    });
  });
  child.unref?.();

  if (!child.pid) {
    const reason = await Promise.race([spawnFailure, new Promise((resolve) => setTimeout(() => resolve(''), 150))]);
    return {
      ...base,
      ok: false,
      previousPid: previousPids[0] ?? null,
      elapsedMs: Date.now() - startedAt,
      error: reason || spawnError || `无法启动 ${nodeBinary}（内置 runtime 或系统 node 均不可用）`,
    };
  }

  const health = await Promise.race([waitHealthy(port, io, startTimeoutMs), spawnFailure.then((error) => ({ ok: false, error }))]);
  if (!health.ok) {
    // A detached child that never became healthy is an orphan the desktop can
    // no longer address through the port (D159).
    try { if (child.pid) io.kill(child.pid); } catch { /* already gone */ }
    return { ...base, ok: false, pid: child.pid ?? null, previousPid: previousPids[0] ?? null, carriedFlags, elapsedMs: Date.now() - startedAt, error: health.error };
  }

  return {
    ok: true,
    port,
    pid: child.pid ?? null,
    previousPid: previousPids[0] ?? null,
    started: previousPids.length === 0,
    carriedFlags,
    elapsedMs: Date.now() - startedAt,
  };
}
