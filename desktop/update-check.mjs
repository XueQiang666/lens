// Update check, opt-in and manual only. Disabled by default; when the user turns
// it on, this module performs one GET to the configured manifest and reads its
// version field. It never downloads a package, never opens a browser and never
// runs on startup by itself — the renderer cannot reach the network at all, so
// this lives in the main process behind an explicit IPC call.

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

export function parseManifest(raw, currentVersion) {
  const version = typeof raw?.version === 'string' ? raw.version.trim() : '';
  if (!/^\d+\.\d+\.\d+/.test(version)) return { ok: false, status: 'error', error: '更新源返回的清单缺少合法 version' };
  return {
    ok: true,
    status: compareVersions(version, currentVersion) > 0 ? 'update' : 'current',
    current: currentVersion,
    latest: version,
    url: typeof raw.url === 'string' ? raw.url : null,
    notes: typeof raw.notes === 'string' ? raw.notes.slice(0, 500) : null,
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
