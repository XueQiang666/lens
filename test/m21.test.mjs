import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.mjs';
import { getAppInfo, loadBuildInfo } from '../desktop/app-info.mjs';
import { compareVersions, normalizeFeedUrl, parseManifest, checkForUpdate } from '../desktop/update-check.mjs';
import { DEFAULT_SETTINGS } from '../desktop/settings.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

test('feed URLs are http(s) only, everything else is rejected', () => {
  assert.equal(normalizeFeedUrl(''), '');
  assert.equal(normalizeFeedUrl('   '), '');
  assert.equal(normalizeFeedUrl('https://example.com/latest.json'), 'https://example.com/latest.json');
  assert.equal(normalizeFeedUrl('http://127.0.0.1:8799/latest.json'), 'http://127.0.0.1:8799/latest.json');
  for (const bad of ['ftp://example.com/x', 'file:///C:/x.json', 'javascript:alert(1)', 'not a url', '//example.com/x']) {
    assert.equal(normalizeFeedUrl(bad), null, bad);
  }
});

test('version comparison is numeric and prerelease-tolerant', () => {
  assert.equal(compareVersions('0.1.43', '0.1.42'), 1);
  assert.equal(compareVersions('0.1.9', '0.1.10'), -1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.2.0-beta.1', '1.2.0'), 0);
  assert.equal(compareVersions('2', '1.9.9'), 1);
});

test('manifest parsing reports update/current and rejects junk', () => {
  assert.deepEqual(parseManifest({ version: '9.9.9' }, '0.1.43').status, 'update');
  assert.deepEqual(parseManifest({ version: '0.1.43' }, '0.1.43').status, 'current');
  assert.equal(parseManifest({}, '0.1.43').ok, false);
  assert.equal(parseManifest({ version: 'latest' }, '0.1.43').ok, false);
  const parsed = parseManifest({ version: '0.2.0', url: 'https://example.com/lens.exe', notes: 'x'.repeat(900) }, '0.1.43');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.notes.length, 500);
});

test('update check performs one GET, never downloads, and reports failures', async () => {
  const calls = [];
  const okFetch = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, json: async () => ({ version: '0.2.0', notes: 'stub' }) };
  };
  const result = await checkForUpdate({ feedUrl: 'http://127.0.0.1:8799/latest.json', currentVersion: '0.1.43', fetchImpl: okFetch });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'update');
  assert.equal(result.latest, '0.2.0');
  assert.equal(calls.length, 1, 'exactly one request per check');
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.body, undefined, 'no upload, no download');

  const httpError = await checkForUpdate({
    feedUrl: 'https://example.com/latest.json',
    currentVersion: '0.1.43',
    fetchImpl: async () => ({ ok: false, status: 503 }),
  });
  assert.equal(httpError.ok, false);
  assert.match(httpError.error, /503/);

  const timeout = await checkForUpdate({
    feedUrl: 'https://example.com/latest.json',
    currentVersion: '0.1.43',
    fetchImpl: async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error; },
  });
  assert.equal(timeout.ok, false);
  assert.match(timeout.error, /超时/);

  let called = 0;
  const badUrl = await checkForUpdate({ feedUrl: 'ftp://example.com/x', currentVersion: '0.1.43', fetchImpl: async () => { called += 1; return { ok: true }; } });
  assert.equal(badUrl.ok, false);
  assert.equal(called, 0, 'invalid scheme never reaches the network');
});

test('build identity prefers the baked file and never invents a commit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-build-info-'));
  const bare = mkdtempSync(join(tmpdir(), 'lens-build-bare-'));
  try {
    mkdirSync(join(dir, 'desktop'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.1.43' }));
    writeFileSync(join(dir, 'desktop', 'build-info.json'), JSON.stringify({ version: '0.1.43', commit: 'abc1234', builtAt: '2026-11-20T00:00:00.000Z' }));
    const baked = loadBuildInfo(dir);
    assert.deepEqual([baked.version, baked.commit, baked.source], ['0.1.43', 'abc1234', 'build']);
    assert.equal(baked.schemaVersion, CURRENT_SCHEMA_VERSION);

    // Packaged without build-info (broken build) must not shell out or invent a hash.
    writeFileSync(join(bare, 'package.json'), JSON.stringify({ version: '0.1.43' }));
    const packagedNoInfo = loadBuildInfo(bare, { packaged: true });
    assert.equal(packagedNoInfo.version, '0.1.43');
    assert.equal(packagedNoInfo.commit, 'unknown');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  }
});

test('build-info script writes version, real HEAD and timestamp', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-build-out-'));
  try {
    const out = join(dir, 'build-info.json');
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-info.mjs'), '--out', out], { cwd: ROOT, encoding: 'utf8' });
    const info = JSON.parse(readFileSync(out, 'utf8'));
    const pkg = JSON.parse(read('package.json'));
    const head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    assert.equal(info.version, pkg.version);
    assert.equal(info.commit, head);
    assert.equal(info.schemaVersion, CURRENT_SCHEMA_VERSION);
    assert.ok(!Number.isNaN(Date.parse(info.builtAt)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installer config targets Windows NSIS with a real 256px icon', () => {
  const pkg = JSON.parse(read('package.json'));
  const build = pkg.build ?? {};
  assert.equal(build.appId, 'com.lens.usage');
  assert.equal(build.asar, true);
  assert.equal(build.win?.target?.[0]?.target, 'nsis');
  assert.equal(build.win?.target?.[0]?.arch?.[0], 'x64');
  assert.equal(build.nsis?.oneClick, false);
  assert.equal(build.nsis?.allowToChangeInstallationDirectory, true);
  for (const dir of ['desktop/**/*', 'src/**/*', 'pricing/**/*']) assert.ok(build.files?.includes(dir), `files must include ${dir}`);

  const icon = readFileSync(join(ROOT, 'desktop', 'assets', 'icon.ico'));
  const count = icon.readUInt16LE(4);
  const sizes = [];
  for (let i = 0; i < count; i += 1) {
    const offset = 6 + i * 16;
    sizes.push(icon[offset] || 256);
  }
  assert.ok(sizes.includes(256), `icon must carry a 256px entry, got ${sizes.join('/')}`);
  for (const script of ['build:info', 'dist', 'dist:dir']) assert.ok(pkg.scripts?.[script], `missing script ${script}`);
});

test('update settings default off and the About page exposes the provenance', () => {
  assert.equal(DEFAULT_SETTINGS.updateCheck, false);
  assert.equal(DEFAULT_SETTINGS.updateCheckUrl, '');
  // Settings is a view of the dashboard window since 0.1.45; the ids carried
  // over unchanged so the acceptance flow keeps addressing the same controls.
  const html = read('desktop/renderer/dashboard.html');
  for (const id of ['app-version', 'app-commit', 'app-built', 'app-runtime', 'app-snapshot', 'update-check', 'update-url', 'check-update', 'download-update', 'install-update']) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /默认关闭/);
  assert.match(html, /sha512/);
  const main = read('desktop/main.mjs');
  assert.equal((main.match(/checkForUpdate\(/g) ?? []).length, 1, 'checks go through one entry point');
  assert.match(main, /settings\.updateCheck !== true/);
  assert.match(main, /scheduleUpdateChecks/, 'auto checks are opt-in and scheduled from one place');
  const preload = read('desktop/preload.cjs');
  assert.match(preload, /invoke\('check-update'\)/);
  assert.match(preload, /invoke\('download-update'\)/);
  assert.match(preload, /invoke\('install-update'\)/);
  assert.doesNotMatch(read('desktop/renderer/dashboard.js'), /fetch\(|XMLHttpRequest|EventSource/);
});

test('version consistency: sourceVersion follows package.json even when build-info is stale', () => {
  // serve 的版本号来自 package.json（PACKAGE_VERSION），所以「运行版本 vs 磁盘」
  // 必须比 package.json。build-info.json 是打包那一刻烘进去的，dev 检出里常年
  // 滞后（本机停在 0.1.84 而 package.json 已 0.1.96），拿它比会报假警。
  const dir = mkdtempSync(join(tmpdir(), 'lens-appinfo-'));
  try {
    mkdirSync(join(dir, 'desktop'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.1.96' }));
    writeFileSync(join(dir, 'desktop', 'build-info.json'), JSON.stringify({ version: '0.1.84', commit: 'f99a7df' }));
    const info = getAppInfo({ root: dir, packaged: false });
    assert.equal(info.version, '0.1.84', 'release identity keeps the baked version (about page semantics unchanged)');
    assert.equal(info.sourceVersion, '0.1.96', 'consistency probe reads package.json');
    assert.equal(info.versionMatchesSource, false);
    // 没有 build-info 时两者应一致
    const bare = mkdtempSync(join(tmpdir(), 'lens-appinfo-bare-'));
    writeFileSync(join(bare, 'package.json'), JSON.stringify({ version: '0.1.96' }));
    const bareInfo = getAppInfo({ root: bare, packaged: false });
    assert.equal(bareInfo.sourceVersion, '0.1.96');
    assert.equal(bareInfo.version, '0.1.96');
    assert.equal(bareInfo.versionMatchesSource, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
