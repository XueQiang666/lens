import assert from 'node:assert/strict';
import { mkdtempSync, promises as fsp, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { inspectFile, readBoundaryAnchor } from '../src/adapters/file-state.mjs';
import { readLineTail } from '../src/adapters/file-incremental/tail.mjs';

async function withFile(content, run) {
  const root = mkdtempSync(join(tmpdir(), 'lens-tail-'));
  const path = join(root, 'session.jsonl');
  writeFileSync(path, content, 'utf8');
  try {
    return await run(path, await inspectFile(path, 'session.jsonl'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('readLineTail returns only complete lines and the offset that stops before a partial one', async () => {
  await withFile('a\nb\nc\npartial', async (path, file) => {
    const tail = await readLineTail(file, 0);
    assert.equal(tail.consumable, 'a\nb\nc\n');
    assert.equal(tail.nextOffset, 6);
    // bytesRead covers the whole snapshot, including the partial line that the
    // cursor refuses to consume — the two numbers are deliberately different.
    assert.equal(tail.bytesRead, 13);
    assert.equal(tail.snapshot.stat.size, 13);
    assert.equal(tail.anchor, await readBoundaryAnchor(path, 6), 'the cursor must carry the boundary it stopped at');
    assert.equal(tail.snapshot.identity, file.identity, 'the snapshot must describe the file that was discovered');
  });
});

test('readLineTail leaves the cursor untouched when the tail is a single partial line', async () => {
  await withFile('complete\n', async (path, file) => {
    const first = await readLineTail(file, 0);
    assert.equal(first.nextOffset, 9);
    writeFileSync(path, 'complete\nhalf', 'utf8');
    const second = await readLineTail(await inspectFile(path, 'session.jsonl'), first.nextOffset);
    assert.equal(second.consumable, '');
    assert.equal(second.nextOffset, first.nextOffset, 'a half line must be retried from the same offset');
    assert.equal(second.bytesRead, 4);
  });
});

test('readLineTail computes the boundary anchor for a consumed prefix', async () => {
  await withFile('a\nb\n', async (path, file) => {
    const tail = await readLineTail(file, 0);
    assert.equal(tail.nextOffset, 4);
    assert.equal(tail.anchor, await readBoundaryAnchor(path, 4));
    assert.ok(tail.anchor, 'a non-zero offset must carry an anchor');
  });
});

test('readLineTail returns the caller fallback when there is nothing to anchor', async () => {
  await withFile('no-newline-yet', async (path, file) => {
    const tail = await readLineTail(file, 0, { fallbackAnchor: 'prev-anchor' });
    assert.equal(tail.consumable, '');
    assert.equal(tail.nextOffset, 0);
    assert.equal(tail.anchor, 'prev-anchor');
  });
});

test('readLineTail lets allowZeroAnchor override the fallback at offset 0', async () => {
  await withFile('no-newline-yet', async (path, file) => {
    const tail = await readLineTail(file, 0, { fallbackAnchor: 'prev-anchor', allowZeroAnchor: true });
    assert.equal(tail.anchor, null, 'allowZeroAnchor recomputes instead of reusing the fallback');
  });
});

test('readLineTail throws instead of returning a partial result when the file was replaced', async () => {
  await withFile('aaaa\nbbbb\n', async (path, file) => {
    // Same size, different head: the descriptor from discovery is now stale.
    writeFileSync(path, 'cccc\ndddd\n', 'utf8');
    await assert.rejects(() => readLineTail(file, 0), /changed|identity/i);
  });
});

// The snapshot guard inside readFileSnapshot only covers the read itself. The
// anchor read opens the file a second time, so the tail helper has to re-assert
// afterwards; this shrinks the file during that second open to prove it does.
// Without the re-assert the helper would hand back a cursor past EOF.
test('readLineTail re-asserts the snapshot after the anchor read', async () => {
  await withFile('aaaa\nbbbb\n', async (path, file) => {
    const realOpen = fsp.open;
    let opens = 0;
    fsp.open = async (...args) => {
      opens += 1;
      if (opens === 2) writeFileSync(path, 'aa', 'utf8');
      return realOpen.apply(fsp, args);
    };
    try {
      await assert.rejects(() => readLineTail(file, 0), /changed/i);
    } finally {
      fsp.open = realOpen;
    }
  });
});

test('readLineTail throws when the file disappeared after discovery', async () => {
  await withFile('a\n', async (path, file) => {
    rmSync(path, { force: true });
    await assert.rejects(() => readLineTail(file, 0), /ENOENT|no such file/i);
  });
});

test('readLineTail rejects an offset past the end of the file', async () => {
  await withFile('a\n', async (path, file) => {
    await assert.rejects(() => readLineTail(file, 99), /shrank|offset/i);
  });
});
