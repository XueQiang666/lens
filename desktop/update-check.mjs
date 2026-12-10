// Update check and download, opt-in only. Disabled by default; when the user
// turns it on, the desktop shell checks the configured manifest on startup and
// every six hours, then offers to download the installer into a temp directory
// and verify it against the manifest's sha512 before running it. The renderer
// cannot reach the network at all: everything here stays in the main process
// behind explicit IPC calls.

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const MAX_INSTALLER_BYTES = 512 * 1024 * 1024;
// The project's own publish channel: every release uploads a `latest.json`
// asset, and GitHub keeps `releases/latest/download` pointing at the newest
// one, so the address never changes between versions. An empty setting means
// "use this"; a saved value overrides it (mirror, internal feed, …).
export const DEFAULT_UPDATE_FEED = 'https://github.com/XueQiang666/lens/releases/latest/download/latest.json';

export function normalizeFeedUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

// Numeric dotted comparison, prerelease suffix ignored: 1.2.10 > 1.2.9. This is
// a product build feed, not npm semver ranges.
export function compareVersions(a, b) {
  const parse = (value) => String(value ?? '').split('-')[0].split('.').map((part) => Number.parseInt(part, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

// sha512 in either hex (128 chars) or base64 (88 chars, `==` padded, as written
// by electron-builder's latest.yml). Everything internal compares hex so the
// two forms never need a second normalisation later.
export function normalizeSha512(raw) {
  const text = String(raw ?? '').trim();
  if (/^[a-f0-9]{128}$/i.test(text)) return text.toLowerCase();
  if (/^[A-Za-z0-9+/]{86}==$/.test(text)) {
    try {
      const hex = Buffer.from(text, 'base64').toString('hex');
      return /^[a-f0-9]{128}$/.test(hex) ? hex : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function parseManifest(raw, currentVersion) {
  const version = typeof raw?.version === 'string' ? raw.version.trim() : '';
  if (!/^\d+\.\d+\.\d+/.test(version)) return { ok: false, status: 'error', error: '更新源返回的清单缺少合法 version' };
  const downloadUrl = normalizeFeedUrl(raw?.url);
  const size = Number(raw?.size);
  return {
    ok: true,
    status: compareVersions(version, currentVersion) > 0 ? 'update' : 'current',
    current: currentVersion,
    latest: version,
    url: downloadUrl || null,
    sha512: normalizeSha512(raw?.sha512),
    size: Number.isFinite(size) && size > 0 ? size : null,
    notes: typeof raw?.notes === 'string' ? raw.notes.slice(0, 500) : null,
  };
}

export async function checkForUpdate({ feedUrl, currentVersion, fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const url = normalizeFeedUrl(feedUrl);
  if (!url) {
    return { ok: false, status: 'error', error: feedUrl ? '更新源必须是 http/https 地址' : '未配置更新源' };
  }
  if (typeof fetchImpl !== 'function') return { ok: false, status: 'error', error: '当前运行时不支持网络请求' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, status: 'error', error: `更新源返回 HTTP ${response.status}` };
    const limit = 1024 * 1024;
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > limit) return { ok: false, status: 'error', error: '更新源响应过大' };
    let manifest = null;
    if (typeof response.text === 'function') {
      const text = await response.text();
      if (Buffer.byteLength(text) > limit) return { ok: false, status: 'error', error: '更新源响应过大' };
      try { manifest = JSON.parse(text); } catch { manifest = null; }
    } else {
      manifest = await response.json().catch(() => null);
    }
    const parsed = parseManifest(manifest, currentVersion);
    return { ...parsed, checkedAt: new Date().toISOString(), feedUrl: url };
  } catch (error) {
    const message = error?.name === 'AbortError' ? '检查超时' : String(error?.message ?? error);
    return { ok: false, status: 'error', error: message, checkedAt: new Date().toISOString() };
  } finally {
    clearTimeout(timer);
  }
}

// Download an installer next to the OS temp dir. The manifest's sha512 is
// mandatory: without it a compromised feed could hand us any executable, so a
// missing hash is a refusal, not a warning. Bytes stream to `<target>.part`
// and are renamed only after the digest matches.
export async function downloadUpdate({
  url,
  sha512,
  destDir,
  fileName = null,
  maxBytes = MAX_INSTALLER_BYTES,
  onProgress = null,
  fetchImpl = globalThis.fetch,
  connectTimeoutMs = 60000,
} = {}) {
  const source = normalizeFeedUrl(url);
  if (!source) return { ok: false, error: '下载地址必须是 http/https 地址' };
  const expected = normalizeSha512(sha512);
  if (!expected) return { ok: false, error: '清单缺少有效的 sha512，拒绝下载' };
  if (typeof destDir !== 'string' || !destDir) return { ok: false, error: '缺少下载目录' };
  if (typeof fetchImpl !== 'function') return { ok: false, error: '当前运行时不支持网络请求' };

  const name = safeInstallerName(fileName, source);
  const target = join(destDir, name);
  const temp = `${target}.part`;
  await mkdir(destDir, { recursive: true });
  await rm(temp, { force: true });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), connectTimeoutMs);
  let response;
  try {
    response = await fetchImpl(source, { method: 'GET', redirect: 'follow', signal: controller.signal });
  } catch (error) {
    clearTimeout(timer);
    const message = error?.name === 'AbortError' ? '下载连接超时' : String(error?.message ?? error);
    return { ok: false, error: message };
  }
  clearTimeout(timer);
  if (!response.ok) return { ok: false, error: `下载返回 HTTP ${response.status}` };
  if (!response.body) return { ok: false, error: '下载响应没有内容' };

  const total = Number(response.headers?.get?.('content-length')) || null;
  if (total && total > maxBytes) return { ok: false, error: '安装包超过大小上限' };

  const hash = createHash('sha512');
  let received = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > maxBytes) {
        callback(new Error('安装包超过大小上限'));
        return;
      }
      hash.update(chunk);
      if (typeof onProgress === 'function') onProgress({ received, total });
      callback(null, chunk);
    },
  });

  try {
    await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(temp));
  } catch (error) {
    await rm(temp, { force: true });
    return { ok: false, error: String(error?.message ?? error) };
  }

  const digest = hash.digest('hex');
  if (digest !== expected) {
    await rm(temp, { force: true });
    return { ok: false, error: 'sha512 校验失败，安装包已丢弃' };
  }
  await rm(target, { force: true });
  await rename(temp, target);
  if (typeof onProgress === 'function') onProgress({ received, total: total ?? received });
  return { ok: true, path: target, bytes: received, sha512: digest };
}

// Installer names come from the feed, so keep them boring: one path segment,
// ASCII only, `.exe` suffix. The main process still re-verifies the digest
// before spawning anything.
function safeInstallerName(fileName, source) {
  let raw = String(fileName ?? '').trim();
  if (!raw) {
    try {
      raw = decodeURIComponent(new URL(source).pathname.split('/').pop() ?? '');
    } catch {
      raw = '';
    }
  }
  const cleaned = raw.replace(/[^\w.\- ()]/g, '_').replace(/^\.+/, '').slice(-120) || 'update.exe';
  return cleaned.toLowerCase().endsWith('.exe') ? cleaned : `${cleaned}.exe`;
}
