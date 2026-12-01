import { randomBytes } from 'node:crypto';
import { closeSync, linkSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

// The lock content is written to a private temporary file and published with an
// atomic hard link. Creating the lock with `open('wx')` and writing the PID
// afterwards left an empty lock if the process died in between; Number('') is 0,
// which never looked like a stale PID and blocked the database forever (D121).
function publish(lockPath, pid) {
  const temp = `${lockPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try { writeFileSync(fd, String(pid)); } finally { closeSync(fd); }
    linkSync(temp, lockPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function acquireFileMutex(filePath, { code = 'file_mutex_busy', message = 'another operation is already running' } = {}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      publish(filePath, process.pid);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        rmSync(filePath, { force: true });
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let pid = 0;
      try {
        pid = Number(readFileSync(filePath, 'utf8'));
      } catch (readError) {
        if (readError?.code === 'ENOENT') continue;
        throw readError;
      }
      if (Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
        } catch {
          rmSync(filePath, { force: true });
          continue;
        }
      } else {
        // Empty/malformed owners are crash residue, never a live owner: the
        // current protocol publishes the complete PID in one link operation.
        rmSync(filePath, { force: true });
        continue;
      }
      const busy = new Error(message);
      busy.code = code;
      throw busy;
    }
  }
  const busy = new Error(message);
  busy.code = code;
  throw busy;
}
