import { walkFiles } from '../adapters/walk.mjs';

const MAX_DEPTH = 4;
const SKIP_DIRS = new Set(['node_modules', '.git', 'canvases', 'memory']);

export async function scanSessionFiles(rootDir) {
  return walkFiles(rootDir, {
    maxDepth: MAX_DEPTH,
    skipDirs: SKIP_DIRS,
    match: (name) => name.endsWith('.jsonl'),
    enrich: (file, _full, relPath) => {
      const parts = relPath.split('/');
      return {
        ...file,
        project: parts.length > 1 ? parts[0] : 'unknown',
        sessionId: parts.at(-1).replace(/\.jsonl$/i, ''),
        recapSessionId: `qoder:${relPath}`,
      };
    },
  });
}
