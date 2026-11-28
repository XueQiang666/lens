import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';

export function readSqliteIdentity(dbPath) {
  let fd;
  try {
    fd = openSync(dbPath, 'r');
    const stat = fstatSync(fd);
    const header = Buffer.alloc(100);
    const read = readSync(fd, header, 0, header.length, 0);
    if (read < 100) throw new Error('sqlite header is incomplete');
    const current = statSync(dbPath);
    if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error('sqlite file changed while reading identity');
    return {
      file: `${stat.dev}:${stat.ino}`,
      size: stat.size,
      // Offset 24 is the file change counter, offset 40 the schema cookie and
      // offset 96 the SQLITE_VERSION_NUMBER of whoever wrote the file. Reading
      // 96 here made every writer upgrade look like a schema change (D47).
      changeCounter: header.readUInt32BE(24),
      schemaCookie: header.readUInt32BE(40),
    };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function sqliteSourceRebuilt(previous, current, { watermark = 0, rowCount = 0, maxUpdatedAt = 0 } = {}) {
  if (!previous || !current) return false;
  if (previous.file !== current.file) return true;
  if (previous.changeCounter !== null && current.changeCounter !== null && current.changeCounter < previous.changeCounter) return true;
  if (previous.schemaCookie !== null && current.schemaCookie !== null && current.schemaCookie !== previous.schemaCookie) return true;
  if (Number(previous.rowCount) > 0 && Number(rowCount) < Number(previous.rowCount)) return true;
  return Number(watermark) > 0 && Number(maxUpdatedAt) < Number(watermark);
}
