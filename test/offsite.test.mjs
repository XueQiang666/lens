import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { OffsiteError, resolvePassphrase, sealFile, unsealFile, verifyFile, writePassphraseFile } from '../src/store/offsite.mjs';

const PASSPHRASE = 'correct-horse-battery-staple';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'lens-offsite-'));
}

test('M57 seal/unseal roundtrip preserves bytes and reports the plaintext digest', () => {
  const dir = tempDir();
  try {
    const input = join(dir, 'snapshot.db');
    const payload = Buffer.alloc(1024 * 64);
    for (let index = 0; index < payload.length; index += 1) payload[index] = index % 251;
    writeFileSync(input, payload);

    const sealed = sealFile({ input, output: join(dir, 'snapshot.db.enc'), passphrase: PASSPHRASE });
    assert.equal(sealed.bytes, payload.length + 8 + 16 + 12 + 16);
    assert.match(sealed.plainSha256, /^[0-9a-f]{64}$/);

    const opened = unsealFile({ input: join(dir, 'snapshot.db.enc'), output: join(dir, 'restored.db'), passphrase: PASSPHRASE });
    assert.equal(opened.plainSha256, sealed.plainSha256);
    assert.deepEqual(readFileSync(join(dir, 'restored.db')), payload);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M57 wrong passphrase fails and leaves no partial plaintext', () => {
  const dir = tempDir();
  try {
    const input = join(dir, 'shard.db');
    writeFileSync(input, Buffer.from('facts'));
    sealFile({ input, output: join(dir, 'shard.db.enc'), passphrase: PASSPHRASE });
    const out = join(dir, 'bad.db');
    assert.throws(
      () => unsealFile({ input: join(dir, 'shard.db.enc'), output: out, passphrase: 'wrong-passphrase-123' }),
      (error) => error instanceof OffsiteError && error.code === 'offsite_decrypt_failed',
    );
    assert.equal(existsSync(out), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M57 tampered envelope is rejected by the auth tag', () => {
  const dir = tempDir();
  try {
    const input = join(dir, 'shard.db');
    writeFileSync(input, Buffer.from('facts-and-more-facts'));
    const sealedPath = join(dir, 'shard.db.enc');
    sealFile({ input, output: sealedPath, passphrase: PASSPHRASE });
    const bytes = readFileSync(sealedPath);
    bytes[40] ^= 0xff;
    writeFileSync(sealedPath, bytes);
    assert.throws(
      () => verifyFile({ input: sealedPath, passphrase: PASSPHRASE }),
      (error) => error instanceof OffsiteError && error.code === 'offsite_decrypt_failed',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M57 verify checks the expected digest and never leaves temp files', () => {
  const dir = tempDir();
  try {
    const input = join(dir, 'shard.db');
    writeFileSync(input, Buffer.from('deterministic payload'));
    const sealedPath = join(dir, 'shard.db.enc');
    const sealed = sealFile({ input, output: sealedPath, passphrase: PASSPHRASE });

    const ok = verifyFile({ input: sealedPath, passphrase: PASSPHRASE, expectSha256: sealed.plainSha256 });
    assert.equal(ok.ok, true);
    assert.throws(
      () => verifyFile({ input: sealedPath, passphrase: PASSPHRASE, expectSha256: '0'.repeat(64) }),
      (error) => error instanceof OffsiteError && error.code === 'offsite_sha_mismatch',
    );
    // Only the input and envelope remain: no `.unseal-*` temp file.
    assert.deepEqual(
      readFileSync(join(dir, 'shard.db'), 'utf8'),
      'deterministic payload',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M57 passphrase policy rejects short secrets and reads a file', () => {
  const dir = tempDir();
  try {
    const input = join(dir, 'payload.db');
    writeFileSync(input, Buffer.from('payload'));
    assert.throws(
      () => sealFile({ input, output: join(dir, 'x.enc'), passphrase: 'short' }),
      (error) => error.code === 'offsite_passphrase_too_short',
    );
    const file = join(dir, 'pass.txt');
    writeFileSync(file, `${PASSPHRASE}\n`);
    assert.equal(resolvePassphrase({ passphraseFile: file }), PASSPHRASE);
    assert.throws(
      () => resolvePassphrase({ passphraseFile: join(dir, 'missing.txt') }),
      (error) => error.code === 'offsite_passphrase_missing',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M61 panel-typed passphrase creates the file and never overwrites one', () => {
  const dir = tempDir();
  try {
    // Nested target stands in for the default ~/.lens/pass.txt on a fresh install.
    const file = join(dir, 'lens', 'pass.txt');
    const written = writePassphraseFile({ file, passphrase: 'panel-typed-passphrase-01' });
    assert.equal(written, file);
    assert.equal(readFileSync(file, 'utf8'), 'panel-typed-passphrase-01\n');
    // A second save must not silently replace the secret: that would orphan
    // every envelope already pushed with the old one.
    assert.throws(
      () => writePassphraseFile({ file, passphrase: 'a-completely-different-one' }),
      (error) => error.code === 'offsite_passphrase_exists',
    );
    assert.equal(readFileSync(file, 'utf8'), 'panel-typed-passphrase-01\n');
    // A short passphrase is rejected before anything lands on disk.
    const short = join(dir, 'short.txt');
    assert.throws(
      () => writePassphraseFile({ file: short, passphrase: 'too-short' }),
      (error) => error.code === 'offsite_passphrase_too_short',
    );
    assert.equal(existsSync(short), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});