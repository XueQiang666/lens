#!/usr/bin/env node
// Bake the release identity into the app before packaging: a packaged install
// has no .git and no node_modules source tree to ask, so version/commit/builtAt
// must travel inside the asar. Run by `npm run dist` (and `dist:dir`).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

function git(args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

const info = {
  version: pkg.version,
  // CI can pin the commit explicitly; local builds read HEAD.
  commit: process.env.LENS_COMMIT || git(['rev-parse', '--short', 'HEAD']) || 'unknown',
  builtAt: new Date().toISOString(),
  schemaVersion: CURRENT_SCHEMA_VERSION,
};

// `--out <path>` lets tests generate the identity without touching the file the
// next package build would bake in.
const outIndex = process.argv.indexOf('--out');
const outArg = outIndex > -1 ? process.argv[outIndex + 1] : null;
const target = outArg
  ? (isAbsolute(outArg) ? outArg : resolve(process.cwd(), outArg))
  : join(root, 'desktop', 'build-info.json');
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, `${JSON.stringify(info, null, 2)}\n`, 'utf8');
process.stdout.write(`${JSON.stringify(info)}\n`);
