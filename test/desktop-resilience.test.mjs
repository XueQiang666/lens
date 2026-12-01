import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { requestLoopback } from '../desktop/ipc-bridge.mjs';
import { loadSettings } from '../desktop/settings.mjs';
import { makeTempHome } from './helpers.mjs';

test('D156 loopback bridge aborts an oversized response instead of buffering it', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ padding: 'x'.repeat(2048) }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await requestLoopback({
      port: server.address().port,
      payload: { path: '/health', method: 'GET' },
      maxResponseBytes: 128,
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'response too large');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('D161 saved port is explicit while a fresh desktop follows lens config', () => {
  const { dir, cleanup } = makeTempHome();
  const previous = process.env.LENS_HOME;
  process.env.LENS_HOME = dir;
  try {
    assert.equal(loadSettings().portExplicit, false);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'desktop-settings.json'), '{"port":9999}\n');
    const saved = loadSettings();
    assert.equal(saved.port, 9999);
    assert.equal(saved.portExplicit, true);
  } finally {
    if (previous === undefined) delete process.env.LENS_HOME;
    else process.env.LENS_HOME = previous;
    cleanup();
  }
});
