#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { defaultConfig } from '../src/config.mjs';
import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CN_NUMBERS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function readText(path) {
  return readFileSync(path, 'utf8');
}

export function checkReleaseConsistency({ root = ROOT, defaultSources = null, schemaVersion = CURRENT_SCHEMA_VERSION } = {}) {
  const checks = [];
  const check = (name, pass, detail = '') => checks.push({ name, pass: Boolean(pass), detail });
  const pkgPath = join(root, 'package.json');
  const lockPath = join(root, 'package-lock.json');
  const changelogPath = join(root, 'CHANGELOG.md');
  const readmePath = join(root, 'README.md');
  const roadmapPath = join(root, 'docs', '12-credit-ledger-account-roadmap.md');
  const examplePath = join(root, 'lens.config.example.json');
  const mcpPath = join(root, 'src', 'mcp', 'usage.mjs');
  for (const path of [pkgPath, lockPath, changelogPath, readmePath, roadmapPath, examplePath, mcpPath]) {
    check(`required release file exists: ${path.slice(root.length + 1)}`, existsSync(path));
  }
  if (checks.some((entry) => !entry.pass)) return checks;

  const pkg = readJson(pkgPath);
  const lock = readJson(lockPath);
  const changelog = readText(changelogPath);
  const readme = readText(readmePath);
  const roadmap = readText(roadmapPath);
  const example = readJson(examplePath);
  const mcpSource = readText(mcpPath);
  const expectedSources = defaultSources ?? Object.keys(defaultConfig().sources);

  check('package version matches lockfile', pkg.version === lock.version, `${pkg.version} vs ${lock.version}`);
  check('CHANGELOG contains the current release', changelog.includes(`## ${pkg.version} —`), pkg.version);
  check('README names the current release', readme.includes(`当前发布：**${pkg.version}**`), pkg.version);
  check('roadmap database baseline matches migrations', roadmap.includes(`数据库基线：schema v${schemaVersion}`), `schema v${schemaVersion}`);
  check('roadmap code baseline matches package version', roadmap.includes(`代码基线：${pkg.version}`), pkg.version);

  const actualSources = Object.keys(example.sources ?? {}).sort();
  const wantedSources = [...expectedSources].sort();
  check('example config source list matches defaultConfig', JSON.stringify(actualSources) === JSON.stringify(wantedSources),
    `missing=${wantedSources.filter((id) => !actualSources.includes(id)).join(',')} extra=${actualSources.filter((id) => !wantedSources.includes(id)).join(',')}`);

  const toolNames = [...mcpSource.matchAll(/server\.registerTool\('([^']+)'/g)].map((match) => match[1]);
  const countMatch = readme.match(/工具面只有([一二两三四五六七八九十\d]+)个只读工具/);
  const documentedCount = countMatch ? CN_NUMBERS[countMatch[1]] ?? Number(countMatch[1]) : null;
  check('README MCP tool count matches registrations', documentedCount === toolNames.length,
    `documented=${documentedCount} registered=${toolNames.length}`);
  check('README names every registered MCP tool', toolNames.length > 0 && toolNames.every((name) => readme.includes(`\`${name}\``)),
    toolNames.join(','));
  return checks;
}

// --fast is a smoke gate: it skips the long Electron perf run and the packaged
// install/matrix checks that require a release build. The full gate runs them.
const FAST_SKIP = new Set(['verify:m20', 'verify:m18']);
const VERIFY_SCRIPTS = [
  'verify:m10', 'verify:m14', 'verify:m16', 'verify:m17', 'verify:restore-drill',
  'verify:dependencies', 'verify:m44', 'verify:m45', 'verify:m46', 'verify:m9',
  'verify:m11', 'verify:m20', 'verify:m27', 'verify:m28', 'verify:m38',
  'verify:m39', 'verify:m47', 'verify:m19', 'verify:qoder-v01', 'verify:qoder-credits', 'verify:m18',
];

export function runGate({ root = ROOT, fast = false, runner = null, defaultSources = null, schemaVersion = CURRENT_SCHEMA_VERSION } = {}) {
  const started = Date.now();
  const checks = checkReleaseConsistency({ root, defaultSources, schemaVersion });
  const run = runner ?? ((script) => {
    const npmCli = process.env.npm_execpath;
    const result = npmCli && existsSync(npmCli)
      ? spawnSync(process.execPath, [npmCli, 'run', script], { cwd: root, env: process.env, stdio: 'inherit', timeout: 600000 })
      : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', script], { cwd: root, env: process.env, stdio: 'inherit', timeout: 600000, shell: process.platform === 'win32' });
    return { pass: result.status === 0, status: result.status, error: result.error?.message ?? null };
  });
  for (const script of ['test', ...VERIFY_SCRIPTS]) {
    if (fast && FAST_SKIP.has(script)) {
      checks.push({ name: `${script} (skipped by --fast)`, pass: true, detail: 'smoke' });
      continue;
    }
    const result = run(script);
    checks.push({ name: script, pass: result.pass, detail: result.error ?? `exit=${result.status}` });
    if (!result.pass) break;
  }
  return { ok: checks.every((entry) => entry.pass), fast, durationMs: Date.now() - started, checks };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = runGate({ fast: process.argv.includes('--fast') });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}
