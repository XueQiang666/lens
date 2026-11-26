import { promises as fs } from 'node:fs';
import { statSync } from 'node:fs';
import { createHash } from 'node:crypto';

const HEAD_BYTES = 256;
const ANCHOR_BEFORE = 4096;

export function fileIdentity(stat) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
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
  if (prev.head !== null && prev.head !== undefined && file.head !== null && file.head !== undefined && prev.head !== file.head) return true;
  if (file.size < prev.offset) return true;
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

export function assertFileSnapshot(file, snapshot) {
  const current = statSync(file.path);
  if (fileIdentity(current) !== snapshot.identity || current.size !== snapshot.stat.size
    || current.mtimeMs !== snapshot.stat.mtimeMs || current.ctimeMs !== snapshot.stat.ctimeMs) {
    throw new Error('file changed before commit');
  }
}

export async function readFileSnapshot(file, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('invalid file offset');
  const handle = await fs.open(file.path, 'r');
  let result;
  try {
    const before = await handle.stat();
    if (file.identity && file.identity !== fileIdentity(before)) throw new Error('file identity changed since discovery');
    if (offset > before.size) throw new Error('file shrank before read');
    const buffer = Buffer.alloc(before.size - offset);
    const bytesRead = await readExact(handle, buffer, offset);
    const head = await readHead(handle);
    const after = await handle.stat();
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      throw new Error('file changed while reading');
    }
    result = { buffer: buffer.subarray(0, bytesRead), bytesRead, head, stat: before, identity: fileIdentity(before) };
  } finally {
    await handle.close();
  }
  assertFileSnapshot(file, result);
  return result;
}
