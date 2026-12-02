import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { assertFileSnapshot, inspectFile, isReplacement, readFileSnapshot } from '../src/adapters/file-state.mjs';

const CHUNK = 4 * 1024 * 1024;

test('file snapshot allows append-only activity but rejects replacement before cursor commit', async () => {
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
    assert.doesNotThrow(() => assertFileSnapshot(file, snapshot), 'an append cannot invalidate an already read prefix');
    writeFileSync(filePath, 'x\n', 'utf8');
    assert.throws(() => assertFileSnapshot(file, snapshot), /changed before commit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ARCH-03 whole-file cursors detect a changed head that grew and a truncation', () => {
  // dsh-style cursor: identity/head/size/anchor but no line offset.
  const before = { identity: 'id', head: 'head-a', size: 4096, mtimeMs: 1, anchor: 'anchor-a' };
  assert.equal(
    isReplacement(before, { identity: 'id', head: 'head-b', size: 8192, mtimeMs: 2 }),
    true,
    'a rewritten head on a larger file is a new incarnation, not an append',
  );
  assert.equal(
    isReplacement(before, { identity: 'id', head: 'head-a', size: 1024, mtimeMs: 2 }),
    true,
    'a file that shrank below the tracked size is a replacement even without an offset',
  );
  assert.equal(
    isReplacement(before, { identity: 'id', head: 'head-a', size: 4096, mtimeMs: 2 }),
    false,
    'the same size and head is not a replacement',
  );
});

test('D50 a read spanning several chunks returns every byte unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-file-state-'));
  try {
    const filePath = join(dir, 'big.jsonl');
    // Three chunks plus a tail that does not land on a boundary: 4 MB * 2 + 1234
    // bytes with a multi-byte character straddling the second chunk boundary.
    const line = `${'x'.repeat(1023)}\n`;
    const lines = [];
    let total = 0;
    while (total < CHUNK * 2 - 1024) {
      lines.push(line);
      total += line.length;
    }
    const straddle = `${'y'.repeat(1021)}中文\n`;
    const source = lines.join('') + straddle;
    writeFileSync(filePath, source, 'utf8');
    const file = await inspectFile(filePath, 'big.jsonl');
    const snapshot = await readFileSnapshot(file, 0);
    assert.equal(snapshot.bytesRead, Buffer.byteLength(source));
    assert.equal(snapshot.buffer.toString('utf8'), source);
    assert.equal(snapshot.buffer.includes(Buffer.from('中文', 'utf8')), true);
    // A later offset read must line up with the same bytes.
    const tail = await readFileSnapshot(file, CHUNK);
    assert.equal(tail.buffer.toString('utf8'), Buffer.from(source, 'utf8').subarray(CHUNK).toString('utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D50 a file above the read limit fails as file_too_large instead of allocating it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-file-state-'));
  try {
    const filePath = join(dir, 'runaway.jsonl');
    writeFileSync(filePath, 'x'.repeat(2048), 'utf8');
    const file = await inspectFile(filePath, 'runaway.jsonl');
    // Inject a small limit instead of materialising a 256 MB fixture.
    await assert.rejects(
      () => readFileSnapshot(file, 0, { limit: 1024 }),
      (error) => {
        assert.equal(error.code, 'file_too_large');
        assert.match(error.message, /file_too_large: .* 2048 bytes remaining, above the 1024 byte read limit/);
        return true;
      },
    );
    // The same file reads fine once the limit allows it.
    const ok = await readFileSnapshot(file, 0, { limit: 4096 });
    assert.equal(ok.bytesRead, 2048);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('D50 a file with no trailing newline is read to the end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lens-file-state-'));
  try {
    const filePath = join(dir, 'torn.jsonl');
    writeFileSync(filePath, `${'a'.repeat(CHUNK + 7)}no-newline-at-eof`, 'utf8');
    const file = await inspectFile(filePath, 'torn.jsonl');
    const snapshot = await readFileSnapshot(file, 0);
    assert.equal(snapshot.bytesRead, Buffer.byteLength(`${'a'.repeat(CHUNK + 7)}no-newline-at-eof`));
    assert.equal(snapshot.buffer.toString('utf8').endsWith('no-newline-at-eof'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
