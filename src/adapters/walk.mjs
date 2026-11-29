import { promises as fs } from 'node:fs';
import path from 'node:path';

import { inspectFile } from './file-state.mjs';

export async function walkFiles(rootDir, {
  match,
  inspect = inspectFile,
  enrich = null,
  maxDepth = Infinity,
  skipDirs = new Set(),
} = {}) {
  const files = [];
  async function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !match(entry.name, full)) continue;
      const relPath = path.relative(rootDir, full).split(path.sep).join('/');
      try {
        const file = await inspect(full, relPath);
        files.push(enrich ? enrich(file, full, relPath) : file);
      } catch {
        continue;
      }
    }
  }
  await walk(rootDir, 0);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}
