// M57: encrypted offsite envelope for lens backups and shards.
//
// A snapshot or shard leaves the machine only as this file. The format is kept
// deliberately small so a restore does not depend on this project's code:
//
//   offset  0   magic "LENSBKP1" (8 ASCII bytes)
//           8   scrypt salt (16 bytes)
//          24   AES-GCM nonce (12 bytes)
//          36   ciphertext (same length as the plaintext)
//   end         GCM auth tag (16 bytes)
//
// Only Node built-ins are used, matching the project's zero-runtime-dependency
// rule. Passphrases never come from argv (process listings and shell history
// keep them): callers pass a file path or an environment variable name.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readSync, rmSync, statSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const OFFSITE_MAGIC = Buffer.from('LENSBKP1');
const SALT_LEN = 16;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
const HEADER_LEN = OFFSITE_MAGIC.length + SALT_LEN + NONCE_LEN;
const MIN_PASSPHRASE = 12;
// N=2^15 costs ~0.1-0.3s per file on a laptop; offsite backup runs a few times
// a week, so there is no reason to pay more.
const SCRYPT_OPTS = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const CHUNK = 4 * 1024 * 1024;

export class OffsiteError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

function deriveKey(passphrase, salt) {
  return scryptSync(passphrase, salt, KEY_LEN, SCRYPT_OPTS);
}

export function validatePassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) {
    throw new OffsiteError('offsite_passphrase_too_short', `passphrase must be at least ${MIN_PASSPHRASE} characters`);
  }
  return passphrase;
}

// The passphrase file is trimmed; an env variable must be set explicitly. The
// error text never echoes the value.
export function resolvePassphrase({ passphraseFile = null, envVar = 'LENS_BACKUP_PASSPHRASE', env = process.env } = {}) {
  if (passphraseFile) {
    if (!existsSync(passphraseFile)) throw new OffsiteError('offsite_passphrase_missing', `passphrase file not found: ${passphraseFile}`);
    // Lazy import keeps the fs surface of this module explicit for tests.
    const { readFileSync } = process.getBuiltinModule('node:fs');
    return validatePassphrase(readFileSync(passphraseFile, 'utf8').trim());
  }
  const value = env?.[envVar];
  if (typeof value === 'string' && value.length >= MIN_PASSPHRASE) return value;
  throw new OffsiteError(
    'offsite_passphrase_missing',
    `no passphrase: pass --passphrase-file <path> or set ${envVar} (>= ${MIN_PASSPHRASE} chars)`,
  );
}

// The desktop panel lets the user type the passphrase instead of hand-creating a
// file. Writing stops at the first existing file: replacing a passphrase would
// make every envelope already pushed undecryptable, so a change stays a manual,
// deliberate act outside this helper.
export function writePassphraseFile({ file, passphrase }) {
  const target = expandHomePath(String(file ?? '').trim());
  if (target === '') throw new OffsiteError('offsite_passphrase_path_missing', 'passphrase file path is empty');
  // Validate before touching the filesystem: a short passphrase must not leave
  // an unusable file behind.
  const text = validatePassphrase(String(passphrase ?? '').trim());
  mkdirSync(dirname(target), { recursive: true });
  let fd;
  try {
    fd = openSync(target, 'wx', 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new OffsiteError('offsite_passphrase_exists', `passphrase file already exists: ${target}; edit or remove it manually to change the passphrase`);
    }
    throw error;
  }
  try {
    writeSync(fd, `${text}\n`);
  } finally {
    closeSync(fd);
  }
  return target;
}

function expandHomePath(value) {
  return value.startsWith('~') ? join(homedir(), value.slice(1)) : value;
}

function readChunks(fd, start, end, onChunk) {
  const buffer = Buffer.allocUnsafe(CHUNK);
  let position = start;
  while (position < end) {
    const want = Math.min(CHUNK, end - position);
    const read = readSync(fd, buffer, 0, want, position);
    if (read === 0) break;
    position += read;
    onChunk(buffer.subarray(0, read));
  }
}

function writeAll(fd, chunk) {
  if (chunk && chunk.length) writeSync(fd, chunk);
}

export function sealFile({ input, output, passphrase, now = () => Date.now() } = {}) {
  if (!input || !output) throw new OffsiteError('offsite_input_required', 'seal requires input and output paths');
  if (!existsSync(input)) throw new OffsiteError('offsite_input_missing', `input not found: ${input}`);
  validatePassphrase(passphrase);
  mkdirSync(dirname(output), { recursive: true });

  const started = now();
  const salt = randomBytes(SALT_LEN);
  const nonce = randomBytes(NONCE_LEN);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), nonce);
  const hash = createHash('sha256');
  const outFd = openSync(output, 'w', 0o600);
  const inFd = openSync(input, 'r');
  try {
    writeAll(outFd, Buffer.concat([OFFSITE_MAGIC, salt, nonce]));
    const size = statSync(input).size;
    readChunks(inFd, 0, size, (chunk) => {
      hash.update(chunk);
      writeAll(outFd, cipher.update(chunk));
    });
    writeAll(outFd, cipher.final());
    writeAll(outFd, cipher.getAuthTag());
  } catch (error) {
    closeSync(inFd);
    closeSync(outFd);
    try { rmSync(output, { force: true }); } catch { /* keep the original failure */ }
    throw error;
  }
  closeSync(inFd);
  closeSync(outFd);
  return { plainSha256: hash.digest('hex'), bytes: statSync(output).size, ms: now() - started };
}

// Unseal writes the plaintext to `output`. On any failure the partial file is
// removed: a half-decrypted backup on disk is exactly the leak this format is
// meant to prevent.
export function unsealFile({ input, output, passphrase, expectSha256 = null, now = () => Date.now() } = {}) {
  if (!input || !output) throw new OffsiteError('offsite_input_required', 'unseal requires input and output paths');
  if (!existsSync(input)) throw new OffsiteError('offsite_input_missing', `input not found: ${input}`);
  validatePassphrase(passphrase);

  const started = now();
  const size = statSync(input).size;
  const inFd = openSync(input, 'r');
  const outFd = openSync(output, 'w', 0o600);
  const hash = createHash('sha256');
  try {
    const header = Buffer.alloc(HEADER_LEN);
    readSync(inFd, header, 0, HEADER_LEN, 0);
    if (!header.subarray(0, OFFSITE_MAGIC.length).equals(OFFSITE_MAGIC)) {
      throw new OffsiteError('offsite_bad_magic', `not a lens backup envelope: ${input}`);
    }
    if (size < HEADER_LEN + TAG_LEN) throw new OffsiteError('offsite_truncated', `truncated envelope: ${input}`);
    const salt = header.subarray(OFFSITE_MAGIC.length, OFFSITE_MAGIC.length + SALT_LEN);
    const nonce = header.subarray(OFFSITE_MAGIC.length + SALT_LEN, HEADER_LEN);
    const decipher = createDecipheriv('aes-256-gcm', deriveKey(passphrase, salt), nonce);
    const tag = Buffer.alloc(TAG_LEN);
    readSync(inFd, tag, 0, TAG_LEN, size - TAG_LEN);
    decipher.setAuthTag(tag);
    readChunks(inFd, HEADER_LEN, size - TAG_LEN, (chunk) => {
      const plain = decipher.update(chunk);
      hash.update(plain);
      writeAll(outFd, plain);
    });
    const tail = decipher.final();
    hash.update(tail);
    writeAll(outFd, tail);
  } catch (error) {
    closeSync(inFd);
    closeSync(outFd);
    try { rmSync(output, { force: true }); } catch { /* keep the original failure */ }
    if (error instanceof OffsiteError) throw error;
    throw new OffsiteError('offsite_decrypt_failed', `wrong passphrase or corrupted envelope: ${error?.message ?? error}`);
  }
  closeSync(inFd);
  closeSync(outFd);

  const plainSha256 = hash.digest('hex');
  if (expectSha256 && expectSha256.toLowerCase() !== plainSha256) {
    try { rmSync(output, { force: true }); } catch { /* keep the original failure */ }
    throw new OffsiteError('offsite_sha_mismatch', `plaintext sha256 mismatch (expected ${expectSha256}, got ${plainSha256})`);
  }
  return { plainSha256, bytes: statSync(output).size, ms: now() - started };
}

// Verify decrypts to a process-unique temp file next to the envelope, checks
// the digest, and always removes the temp file.
export function verifyFile({ input, passphrase, expectSha256 = null } = {}) {
  if (!input) throw new OffsiteError('offsite_input_required', 'verify requires an input path');
  const temp = join(dirname(input), `.unseal-${process.pid}-${randomBytes(4).toString('hex')}.db`);
  try {
    const result = unsealFile({ input, output: temp, passphrase, expectSha256 });
    return { ok: true, ...result };
  } finally {
    try { rmSync(temp, { force: true }); } catch { /* already gone */ }
  }
}