import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  DEFAULT_UPDATE_FEED,
  MAX_INSTALLER_BYTES,
  compareVersions,
  downloadUpdate,
  normalizeFeedUrl,
  normalizeSha512,
  parseManifest,
} from '../desktop/update-check.mjs';

function sha512Hex(buffer) {
  return createHash('sha512').update(buffer).digest('hex');
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'lens-update-'));
}

function serveBytes(bytes, { headers = {}, status = 200 } = {}) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      res.writeHead(status, { 'content-length': bytes.length, ...headers });
      res.end(bytes);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ url: `http://127.0.0.1:${port}/Lens-Setup-9.9.9.exe`, close: () => server.close() });
    });
  });
}

test('the bundled default feed is a stable releases/latest asset address', () => {
  assert.match(DEFAULT_UPDATE_FEED, /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/latest\/download\/latest\.json$/);
  assert.equal(normalizeFeedUrl(DEFAULT_UPDATE_FEED), DEFAULT_UPDATE_FEED);
});

test('normalizeFeedUrl only accepts http and https', () => {
  assert.equal(normalizeFeedUrl('https://example.com/latest.json'), 'https://example.com/latest.json');
  assert.equal(normalizeFeedUrl('http://127.0.0.1/x'), 'http://127.0.0.1/x');
  assert.equal(normalizeFeedUrl('file:///C:/evil.json'), null);
  assert.equal(normalizeFeedUrl('javascript:alert(1)'), null);
  assert.equal(normalizeFeedUrl(''), '');
  assert.equal(normalizeFeedUrl(null), '');
});

test('normalizeSha512 accepts hex and electron-builder base64, rejects junk', () => {
  const bytes = Buffer.from('lens');
  const hex = sha512Hex(bytes);
  const base64 = createHash('sha512').update(bytes).digest('base64');
  assert.equal(normalizeSha512(hex), hex);
  assert.equal(normalizeSha512(hex.toUpperCase()), hex);
  assert.equal(normalizeSha512(base64), hex);
  assert.equal(normalizeSha512(''), null);
  assert.equal(normalizeSha512('abc'), null);
  assert.equal(normalizeSha512('z'.repeat(128)), null);
});

test('compareVersions compares numerically and ignores prerelease suffixes', () => {
  assert.equal(compareVersions('1.2.10', '1.2.9'), 1);
  assert.equal(compareVersions('1.2.9', '1.2.10'), -1);
  assert.equal(compareVersions('0.1.184', '0.1.184'), 0);
  assert.equal(compareVersions('0.2.0-beta.1', '0.1.9'), 1);
});

test('parseManifest keeps the download fields and validates the url', () => {
  const hex = sha512Hex(Buffer.from('x'));
  const parsed = parseManifest({
    version: '0.2.0',
    url: 'https://example.com/Lens-Setup-0.2.0.exe',
    sha512: hex,
    size: 123,
    notes: 'n'.repeat(900),
  }, '0.1.184');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.status, 'update');
  assert.equal(parsed.latest, '0.2.0');
  assert.equal(parsed.url, 'https://example.com/Lens-Setup-0.2.0.exe');
  assert.equal(parsed.sha512, hex);
  assert.equal(parsed.size, 123);
  assert.ok(parsed.notes.length <= 500);

  const unsafe = parseManifest({ version: '0.2.0', url: 'javascript:alert(1)', sha512: 'nope' }, '0.1.184');
  assert.equal(unsafe.url, null);
  assert.equal(unsafe.sha512, null);
  assert.equal(unsafe.status, 'update');
});

test('downloadUpdate streams to temp, verifies sha512 and reports progress', async () => {
  const bytes = Buffer.alloc(256 * 1024, 7);
  const server = await serveBytes(bytes);
  const dir = tempDir();
  const progress = [];
  try {
    const result = await downloadUpdate({
      url: server.url,
      sha512: sha512Hex(bytes),
      destDir: dir,
      fileName: 'Lens-Setup-0.2.0.exe',
      onProgress: (p) => progress.push(p),
    });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.bytes, bytes.length);
    assert.equal(result.sha512, sha512Hex(bytes));
    assert.ok(result.path.endsWith('Lens-Setup-0.2.0.exe'));
    assert.deepEqual(readFileSync(result.path), bytes);
    assert.ok(progress.length >= 1);
    assert.equal(progress.at(-1).received, bytes.length);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadUpdate refuses a wrong digest and removes the partial file', async () => {
  const bytes = Buffer.alloc(4096, 1);
  const server = await serveBytes(bytes);
  const dir = tempDir();
  try {
    const result = await downloadUpdate({
      url: server.url,
      sha512: sha512Hex(Buffer.from('other')),
      destDir: dir,
      fileName: 'Lens-Setup-0.2.0.exe',
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /sha512/);
    assert.equal(existsSync(join(dir, 'Lens-Setup-0.2.0.exe')), false);
    assert.equal(existsSync(join(dir, 'Lens-Setup-0.2.0.exe.part')), false);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadUpdate requires a digest and enforces the size cap', async () => {
  const dir = tempDir();
  const server = await serveBytes(Buffer.alloc(8192, 2));
  try {
    const noHash = await downloadUpdate({ url: server.url, sha512: '', destDir: dir });
    assert.equal(noHash.ok, false);
    assert.match(noHash.error, /sha512/);

    const tooBig = await downloadUpdate({
      url: server.url,
      sha512: sha512Hex(Buffer.alloc(8192, 2)),
      destDir: dir,
      maxBytes: 1024,
    });
    assert.equal(tooBig.ok, false);
    assert.match(tooBig.error, /大小上限/);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('downloadUpdate rejects non-http download urls', async () => {
  const result = await downloadUpdate({
    url: 'file:///C:/Lens.exe',
    sha512: sha512Hex(Buffer.from('x')),
    destDir: tempDir(),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /http\/https/);
  assert.ok(MAX_INSTALLER_BYTES >= 100 * 1024 * 1024);
});
