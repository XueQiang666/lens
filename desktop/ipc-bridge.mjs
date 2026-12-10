// Loopback bridge between the sandboxed renderers and the local `serve`
// process. The renderers never open sockets themselves (webSecurity stays on):
// every read/POST goes through `ipcMain.handle('api-request')` and the single
// main-process SSE stream is fanned out as `server-frame` IPC messages.
//
// Kept dependency-free and side-effect-free so the policy can be unit tested
// without Electron.
import http from 'node:http';

export const API_METHODS = new Set(['GET', 'POST']);
export const MAX_PATH_LENGTH = 2048;
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

// Only the read models the windows actually render, plus the two mutating
// endpoints they expose (collector toggle, alert mute).
const ALLOWED_EXACT = new Set(['/snapshot', '/health']);
const API_PREFIX = '/api/';

/**
 * Normalise and validate a renderer request. Returns `{ path, method }` or
 * throws a short reason; the error is surfaced to the renderer as a failed
 * response instead of being forwarded anywhere.
 */
export function validateRequest(payload) {
  if (!payload || typeof payload !== 'object') throw new Error('bad request');
  const rawPath = payload.path;
  const rawMethod = payload.method ?? 'GET';
  if (typeof rawPath !== 'string') throw new Error('bad path');
  if (typeof rawMethod !== 'string') throw new Error('bad method');

  const method = rawMethod.toUpperCase();
  if (!API_METHODS.has(method)) throw new Error('method not allowed');

  if (rawPath.length === 0 || rawPath.length > MAX_PATH_LENGTH) throw new Error('bad path');
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) throw new Error('path must be loopback-relative');
  if (/[\\\s\u0000-\u001f]/.test(rawPath)) throw new Error('bad path');
  if (rawPath.includes('#') || rawPath.includes('://')) throw new Error('bad path');

  const queryAt = rawPath.indexOf('?');
  const rawPathname = queryAt >= 0 ? rawPath.slice(0, queryAt) : rawPath;
  const query = queryAt >= 0 ? rawPath.slice(queryAt) : '';
  let pathname = rawPathname;
  for (let depth = 0; depth < 3; depth += 1) {
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch { throw new Error('bad path encoding'); }
    if (decoded === pathname) break;
    pathname = decoded;
  }
  if (pathname !== rawPathname) throw new Error('encoded path not allowed');
  if (!pathname.startsWith('/') || pathname.startsWith('//')) throw new Error('bad path');
  if (pathname.split('/').some((segment) => segment === '.' || segment === '..')) throw new Error('path traversal');

  const allowed = ALLOWED_EXACT.has(pathname) || pathname.startsWith(API_PREFIX);
  if (!allowed) throw new Error('path not allowed');
  if (method === 'POST' && !pathname.startsWith(API_PREFIX)) throw new Error('read-only endpoint');

  return { path: pathname + query, method };
}

/**
 * Perform one loopback request from the main process. Never rejects on
 * transport errors: the renderer gets `{ ok:false, status:0, error }` so a
 * stopped serve degrades to the existing "重连中" UI instead of an IPC throw.
 */
export function requestLoopback({ port, host = '127.0.0.1', token = null, payload, timeoutMs = 10000, maxResponseBytes = MAX_RESPONSE_BYTES }) {
  return new Promise((resolve) => {
    let target;
    try {
      target = validateRequest(payload);
    } catch (error) {
      resolve({ ok: false, status: 0, error: String(error.message ?? error) });
      return;
    }

    let body;
    if (target.method === 'POST') {
      const source = payload?.body;
      body = typeof source === 'string' ? source : JSON.stringify(source ?? {});
      if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
        resolve({ ok: false, status: 0, error: 'body too large' });
        return;
      }
    }

    const headers = body === undefined
      ? (token ? { Authorization: `Bearer ${token}` } : {})
      : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...(token ? { Authorization: `Bearer ${token}` } : {}) };

    const req = http.request({ host, port, path: target.path, method: target.method, headers }, (res) => {
      let text = '';
      let bytes = 0;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxResponseBytes) {
          res.destroy();
          resolve({ ok: false, status: 0, error: 'response too large' });
          return;
        }
        text += chunk;
      });
      res.on('end', () => {
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = null; }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json });
      });
      res.on('error', (error) => resolve({ ok: false, status: 0, error: String(error?.message ?? error) }));
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ ok: false, status: 0, error: 'timeout' });
    });
    req.on('error', (error) => resolve({ ok: false, status: 0, error: String(error?.message ?? error) }));
    req.end(body);
  });
}

/**
 * Split one raw SSE frame into `{ event, data, id }`. Comment-only frames
 * (heartbeat `: ping`) return null so they are neither broadcast nor parsed.
 * `id` is the SSE event id (the usage seq) when present, so the main process
 * can resume with Last-Event-ID after a reconnect (D16).
 */
export function parseSseFrame(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let event = 'usage';
  let data = '';
  let id = null;
  let hasData = false;
  for (const line of raw.split('\n')) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('id:')) id = line.slice(3).trim();
    else if (line.startsWith('data:')) {
      const value = line.slice(5);
      data += value.startsWith(' ') ? value.slice(1) : value;
      hasData = true;
    }
  }
  if (!hasData) return null;
  return { event, data, id };
}

/**
 * Only our own file:// renderer pages may talk to the bridge. A remote page
 * loaded into a window (or a devtools extension) must not inherit it.
 * D17-4: anchor to the app's own renderer directory, not any path that merely
 * contains the substring (a foreign page at /evil/desktop/renderer/ must fail).
 *
 * Electron hands us the frame URL in encoded form (`%20` for spaces, UTF-8
 * escapes for non-ASCII). An install under `D:\Program Files\Lens` would never
 * match the raw prefix, so decode before comparing. decodeURI leaves reserved
 * characters alone, so an encoded `/` or `..` cannot widen the prefix match.
 */
export function isTrustedSenderUrl(url, rendererRoot = null) {
  if (typeof url !== 'string' || !url.startsWith('file://')) return false;
  const normalised = decodePath(url).replace(/\\/g, '/');
  if (rendererRoot) {
    let root = rendererRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!root.startsWith('/')) root = `/${root}`; // Windows drive paths: file:///D:/...
    return normalised.startsWith(`file://${root}/`);
  }
  return normalised.includes('/desktop/renderer/');
}

function decodePath(value) {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
}
