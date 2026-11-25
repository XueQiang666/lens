import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { assertFileSnapshot, inspectFile, isReplacement, readFileSnapshot } from '../src/adapters/file-state.mjs';

test('file snapshot rejects a path changed before cursor commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-file-state-'));
  try {
    const filePath = join(dir, 'session.jsonl');
    writeFileSync(filePath, 'first\n', 'utf8');
    const file = await inspectFile(filePath, 'session.jsonl');
    assert.notEqual(file.head, Buffer.from('first\n').toString('base64'), 'head anchor must be a digest, not source bytes');
    assert.equal(isReplacement(
      { identity: 'old', head: 'same', size: 5, offset: 5, mtimeMs: 1 },
      { identity: 'old', head: 'same', size: 6, offset: 5, mtimeMs: 2 },
    ), true, 'a changed legacy cursor without an anchor is safely rebuilt once');
    assert.equal(isReplacement(
      { identity: 'old', head: file.head, size: file.size, offset: file.size, anchor: 'same' },
      { ...file, identity: 'new' },
    ), true, 'a new file identity must force replacement detection');
    const snapshot = await readFileSnapshot(file, 0);
    appendFileSync(filePath, 'second\n', 'utf8');
    assert.throws(() => assertFileSnapshot(file, snapshot), /changed before commit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
