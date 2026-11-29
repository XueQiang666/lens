import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

export function acquireFileMutex(filePath, { code = 'file_mutex_busy', message = 'another operation is already running' } = {}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(filePath, 'wx', 0o600);
      try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        rmSync(filePath, { force: true });
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const pid = Number(readFileSync(filePath, 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); } catch { rmSync(filePath, { force: true }); continue; }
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
