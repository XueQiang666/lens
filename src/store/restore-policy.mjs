import { realpathSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';

import { BACKUP_PATTERN } from './backup.mjs';

const PRE_RESTORE_PATTERN = /^lens-pre-restore-\d{4}-\d{2}-\d{2}-\d{6}(?:-\d+)?\.db$/;

export function allowedRestoreSnapshot(snapshotPath, backupsDir) {
  if (typeof snapshotPath !== 'string' || typeof backupsDir !== 'string') return false;
  try {
    const base = realpathSync(resolve(backupsDir));
    const target = realpathSync(resolve(snapshotPath));
    const rel = relative(base, target);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
    return BACKUP_PATTERN.test(basename(target)) || PRE_RESTORE_PATTERN.test(basename(target));
  } catch {
    return false;
  }
}
