import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const serverPath = join(process.cwd(), 'src', 'realtime', 'server.mjs');
const handlersDir = join(process.cwd(), 'src', 'realtime', 'handlers');

// Comments describe the rules, so they must not be able to trip them.
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

const serverSource = stripComments(readFileSync(serverPath, 'utf8'));

// server.mjs is the composition root of the realtime layer. Each rule below is
// one way it stopped being that: a route decision, a query, or a handler body
// growing back inside the facade.

test('the server facade does not dispatch routes itself', () => {
  assert.ok(
    !/url\.pathname\s*===/.test(serverSource),
    'pathname matching belongs in handlers/, not in the facade',
  );
});

test('the server facade does not query the database', () => {
  assert.ok(
    !/\bdb\.(prepare|exec)\s*\(/.test(serverSource),
    'the facade may pass the db handle around but must not read or write through it',
  );
});

test('the server facade declares no request handlers', () => {
  const declared = [...serverSource.matchAll(/function\s+(handle[A-Z]\w*)/g)].map((match) => match[1]);
  assert.deepEqual(declared, [], `these handlers belong in handlers/: ${declared.join(', ')}`);
});

test('handler modules do not build a server or an http listener', () => {
  for (const file of readdirSync(handlersDir)) {
    const source = stripComments(readFileSync(join(handlersDir, file), 'utf8'));
    assert.ok(!/from\s+'node:http'/.test(source), `${file} must not own the listener`);
    assert.ok(!/createRealtimeServer/.test(source), `${file} must not construct the server it runs in`);
  }
});
