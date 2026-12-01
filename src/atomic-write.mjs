import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export function writeAtomic(file, text, {
  mode = 0o600,
  renameImpl = renameSync,
  unlinkImpl = unlinkSync,
  writeFileImpl = writeFileSync,
} = {}) {
  const tmp = join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    writeFileImpl(tmp, text, { encoding: 'utf8', mode });
    const fd = openSync(tmp, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameImpl(tmp, file);
        break;
      } catch (error) {
        if (error?.code !== 'EPERM' || attempt >= 5) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    // Make the rename durable too. Opening a directory is not portable
    // (Windows rejects it), so this is best-effort with the file fsync above
    // still guaranteeing complete content (D174).
    try {
      const dirFd = openSync(dirname(file), 'r');
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } catch { /* platform does not expose directory fsync */ }
  } catch (error) {
    try { if (existsSync(tmp)) unlinkImpl(tmp); } catch { /* preserve the original write failure */ }
    throw error;
  }
}
