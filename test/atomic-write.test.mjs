import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { writeAtomic } from '../src/atomic-write.mjs';

test('atomic write publishes complete text and preserves the old file on failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-atomic-write-'));
  try {
    const file = join(dir, 'settings.json');
    writeFileSync(file, 'old\n');
    writeAtomic(file, 'new\n');
    assert.equal(readFileSync(file, 'utf8'), 'new\n');
    assert.throws(() => writeAtomic(file, 'broken\n', {
      renameImpl() { throw Object.assign(new Error('locked'), { code: 'EPERM' }); },
    }), /locked/);
    assert.equal(readFileSync(file, 'utf8'), 'new\n');
    assert.deepEqual(readdirSync(dir), ['settings.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
