import { promises as fs } from 'node:fs';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';

const HEAD_BYTES = 256;
const ANCHOR_BEFORE = 4096;
// D50: session logs are appended to while we read them, so a runaway or
// corrupted file can claim any size. Reading it in one Buffer.alloc killed the
// whole serve process with an OOM; the cap turns that into one recorded
// `file_too_large` error for one file while every other source keeps ingesting.
export const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
// Reads are issued in fixed slices so peak memory never depends on how the OS
// or the filesystem rounds a huge request.
const READ_CHUNK_BYTES = 4 * 1024 * 1024;

function fileTooLarge(filePath, size, limit) {
  const error = new Error(`file_too_large: ${filePath} has ${size} bytes remaining, above the ${limit} byte read limit`);
  error.code = 'file_too_large';
  return error;
}

// D61: the identity only has to answer "is this still the same file behind that
// path". Device plus file index does that on every platform we ship to;
// birthtime does not (Windows reports it from a different field depending on
// whether the stat came from a path or an open descriptor, and some filesystems
// leave it at zero), so it is deliberately not part of the identity any more.
export function fileIdentity(stat) {
  return `${stat.dev}:${stat.ino}`;
}

async function readHead(handle) {
  const buffer = Buffer.alloc(HEAD_BYTES);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
  return createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('base64');
}

export async function inspectFile(filePath, relPath) {
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    return {
      path: filePath,
      relPath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      identity: fileIdentity(stat),
      head: await readHead(handle),
    };
  } finally {
    await handle.close();
  }
}

export async function readBoundaryAnchor(filePath, offset) {
  if (!Number.isSafeInteger(offset) || offset <= 0) return null;
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (offset > stat.size) return null;
    const start = Math.max(0, offset - ANCHOR_BEFORE);
    const length = offset - start;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('base64');
  } finally {
    await handle.close();
  }
}

export async function readPrefixDigest(filePath, length) {
  if (!Number.isSafeInteger(length) || length < 0) throw new Error('invalid prefix length');
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (length > stat.size) throw new Error('file shrank before prefix read');
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(Math.min(65536, length || 1));
    let position = 0;
    while (position < length) {
      const wanted = Math.min(buffer.length, length - position);
      const bytesRead = await readExact(handle, buffer, position, wanted);
      if (!bytesRead) throw new Error('short prefix read');
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest('base64');
  } finally {
    await handle.close();
  }
}

export function hasFileTracking(prev) {
  return Boolean(prev?.identity && prev.head !== undefined && Object.hasOwn(prev, 'anchor'));
}

export function isReplacement(prev, file) {
  if (!prev) return false;
  if (prev.identity && file.identity && prev.identity !== file.identity) return true;
  if (prev.head !== null && prev.head !== undefined && file.head !== null && file.head !== undefined && prev.head !== file.head
    && (file.size === prev.size || (prev.size >= HEAD_BYTES && file.size >= HEAD_BYTES))) return true;
  // Cursors from whole-file decoders (dsh) carry no line offset; the last size
  // is the only watermark they track, so it stands in for `offset` here. A
  // file that shrank below it — including one truncated to zero — is a new
  // incarnation even when its head still matches (ARCH-03).
  const consumed = Number.isFinite(prev.offset) ? prev.offset : prev.size;
  if (Number.isFinite(consumed) && file.size < consumed) return true;
  return prev.anchor === undefined && (file.size !== prev.size || file.mtimeMs !== prev.mtimeMs);
}

async function readExact(handle, buffer, offset, length = buffer.length) {
  let position = 0;
  while (position < length) {
    const { bytesRead } = await handle.read(buffer, position, length - position, offset + position);
    if (!bytesRead) break;
    position += bytesRead;
  }
  return position;
}

export function createSnapshotGuard(entries) {
  return {
    validate() {
      for (const entry of entries) assertFileSnapshot(entry.file, entry.snapshot);
    },
  };
}

function readSnapshotSync(filePath) {
  const handle = openSync(filePath, 'r');
  try {
    const stat = fstatSync(handle);
    const buffer = Buffer.alloc(HEAD_BYTES);
    const bytesRead = readSync(handle, buffer, 0, buffer.length, 0);
    return { stat, head: createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('base64') };
  } finally {
    closeSync(handle);
  }
}

// D61: this check decides whether the bytes a cursor is about to record still
// describe the file on disk, so it compares content, never timestamps. Windows
// moves ctime on access and reports birthtime differently through a path than
// through a descriptor; both made an untouched file look replaced, which threw
// on the first read of every source. The stat here comes from the descriptor it
// just opened, so the identity it compares is the same kind `inspectFile`
// recorded.
export function assertFileSnapshot(file, snapshot) {
  const current = readSnapshotSync(file.path);
  const sameSize = current.stat.size === snapshot.stat.size;
  if (fileIdentity(current.stat) !== snapshot.identity || current.stat.size < snapshot.stat.size
    || ((snapshot.stat.size >= HEAD_BYTES || sameSize) && current.head !== snapshot.head)) {
    throw new Error('file changed before commit');
  }
}

export async function readFileSnapshot(file, offset = 0, { limit = MAX_SNAPSHOT_BYTES } = {}) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('invalid file offset');
  const handle = await fs.open(file.path, 'r');
  let result;
  try {
    const before = await handle.stat();
    if (file.identity && file.identity !== fileIdentity(before)) throw new Error('file identity changed since discovery');
    if (offset > before.size) throw new Error('file shrank before read');
    const remaining = before.size - offset;
    // Refuse instead of truncating: every caller needs the whole tail to parse a
    // frame or a JSON body, and a truncated read would just be retried next tick.
    if (remaining > limit) throw fileTooLarge(file.path, remaining, limit);
    const parts = [];
    let read = 0;
    while (read < remaining) {
      // Never allocate the tail in one go: a runaway session file must fail as
      // one source instead of OOM-killing the collector process.
      const size = Math.min(remaining - read, READ_CHUNK_BYTES);
      const chunk = Buffer.alloc(size);
      const bytes = await readExact(handle, chunk, offset + read);
      if (!bytes) break;
      parts.push(chunk.subarray(0, bytes));
      read += bytes;
      if (bytes < size) break;
    }
    const buffer = parts.length === 1 ? parts[0] : Buffer.concat(parts, read);
    const head = await readHead(handle);
    const after = await handle.stat();
    if (after.size < before.size) throw new Error('file changed while reading');
    if (after.size === before.size || before.size >= HEAD_BYTES) {
      const currentHead = await readHead(handle);
      if (currentHead !== file.head) throw new Error('file changed while reading');
    }
    result = { buffer, bytesRead: read, head, stat: before, identity: fileIdentity(before) };
  } finally {
    await handle.close();
  }
  assertFileSnapshot(file, result);
  return result;
}
