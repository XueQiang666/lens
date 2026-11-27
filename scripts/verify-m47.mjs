#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openDatabase } from '../src/db/index.mjs';
import { defaultConfig } from '../src/config.mjs';
import { collectExpandedRecap } from '../src/recap/expanded-store.mjs';
import { queryRecap } from '../src/recap/query.mjs';
import { summarizeSources } from '../src/recap/aggregate.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const suites = [
  'test/recap-expanded.test.mjs',
  'test/recap-todo-state.test.mjs',
  'test/recap-api.test.mjs',
  'test/project-archive.test.mjs',
];
const checks = [];
for (const suite of suites) {
  const result = spawnSync(process.execPath, ['--test', suite], { cwd: ROOT, stdio: 'inherit' });
  checks.push({ name: suite, pass: result.status === 0, detail: `exit=${result.status}` });
  if (result.status !== 0) break;
}
const config = defaultConfig();
const db = openDatabase(':memory:');
let realProbe;
try {
  const stats = await collectExpandedRecap(db, { sources: config.sources, timezone: config.timezone });
  const available = ['raccoon', 'dsh'].every((source) => stats.sources[source]?.status === 'available');
  if (!available) {
    realProbe = { name: 'real dsh/raccoon probe', pass: true, detail: 'skipped: real sources unavailable' };
  } else {
    const window = queryRecap(db, { days: 30, timezone: config.timezone });
    const bySource = new Map(summarizeSources(window.sessions).map((row) => [row.source, row]));
    const pass = ['raccoon', 'dsh'].every((source) => {
      const row = bySource.get(source);
      return row?.sessions > 0 && row.tools > 0 && row.edits > 0 && stats.sources[source].badLines === 0;
    });
    realProbe = { name: 'real dsh/raccoon probe', pass, detail: JSON.stringify(Object.fromEntries(bySource)) };
  }
} finally {
  db.close();
}
checks.push(realProbe);
const ok = checks.every((check) => check.pass);
console.log(JSON.stringify({ ok, checks }, null, 2));
process.exitCode = ok ? 0 : 1;
