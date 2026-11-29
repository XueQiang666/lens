import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { linePrefix, nextLineOffset, readLineAnchor } from '../src/adapters/line-source.mjs';
import { toInt, toToken } from '../src/adapters/util.mjs';
import { walkFiles } from '../src/adapters/walk.mjs';
import { projectKeyFromPath } from '../src/report/project-key.mjs';

test('adapter numeric helpers preserve integer and non-negative token semantics', () => {
  assert.equal(toInt('-2.9'), -2);
  assert.equal(toInt('3.8'), 3);
  assert.equal(toInt(''), null);
  assert.equal(toInt(Infinity), null);
  assert.equal(toToken('-1'), null);
  assert.equal(toToken('4.8'), 4);
});

test('project path keys keep the existing separator algorithm', () => {
  assert.equal(projectKeyFromPath('D:\\workspace\\demo\\'), 'D--workspace-demo');
  assert.equal(projectKeyFromPath('/workspace/demo/'), '-workspace-demo');
  assert.equal(projectKeyFromPath(''), null);
});

test('walkFiles preserves recursive matching, sorting, depth and skip rules', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lens-adapter-walk-'));
  try {
    mkdirSync(join(root, 'b'), { recursive: true });
    mkdirSync(join(root, 'a', 'deep'), { recursive: true });
    mkdirSync(join(root, 'node_modules'), { recursive: true });
    writeFileSync(join(root, 'b', 'two.jsonl'), '{}\n');
    writeFileSync(join(root, 'a', 'one.jsonl'), '{}\n');
    writeFileSync(join(root, 'a', 'deep', 'three.jsonl'), '{}\n');
    writeFileSync(join(root, 'node_modules', 'ignored.jsonl'), '{}\n');
    const files = await walkFiles(root, { match: (name) => name.endsWith('.jsonl'), maxDepth: 1, skipDirs: new Set(['node_modules']) });
    assert.deepEqual(files.map((file) => file.relPath), ['a/one.jsonl', 'b/two.jsonl']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('linePrefix handles UTF-8 tails and readLineAnchor preserves fallback rules', async () => {
  const prefix = linePrefix(Buffer.from('完整行\n半行', 'utf8'));
  assert.equal(prefix.text, '完整行\n');
  assert.equal(prefix.bytes, Buffer.byteLength('完整行\n'));
  assert.equal(nextLineOffset(7, prefix), 7 + prefix.bytes);
  assert.deepEqual(linePrefix(''), { text: '', bytes: 0 });

  const dir = mkdtempSync(join(tmpdir(), 'lens-line-source-'));
  try {
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, 'first\nsecond\n');
    assert.equal(await readLineAnchor(file, 0, { fallback: 'old' }), 'old');
    assert.equal(await readLineAnchor(file, 0, { allowZero: true }), null);
    assert.ok(await readLineAnchor(file, 6));
    assert.ok(await readLineAnchor(file, 6));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
