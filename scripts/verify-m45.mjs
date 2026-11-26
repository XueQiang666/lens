#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { checkReleaseConsistency, runGate } from './gate.mjs';
import { assertRenderHealth } from './render-health.mjs';

const root = mkdtempSync(join(tmpdir(), 'lens-verify-m45-'));
const results = [];

function check(name, pass, detail = {}) {
  results.push({ name, pass: Boolean(pass), detail });
}

function write(rel, text) {
  const path = join(root, rel);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

function json(rel, value) {
  write(rel, JSON.stringify(value, null, 2));
}

function reset() {
  json('package.json', { name: 'lens', version: '1.2.3' });
  json('package-lock.json', { name: 'lens', version: '1.2.3', lockfileVersion: 3, packages: { '': { name: 'lens', version: '1.2.3' } } });
  write('CHANGELOG.md', '# Changelog\n\n## 1.2.3 — 2026-11-27\n');
  write('README.md', '# lens\n\n当前发布：**1.2.3**\n\n工具面只有两个只读工具：`usage_report` 与 `usage_query`。\n');
  write('docs/12-credit-ledger-account-roadmap.md', '> 日期：2026-11-27；代码基线：1.2.3；数据库基线：schema v16。\n');
  json('lens.config.example.json', { sources: { fixture: { enabled: false } } });
  write('src/mcp/usage.mjs', "server.registerTool('usage_report', {});\nserver.registerTool('usage_query', {});\n");
}

function consistency() {
  return checkReleaseConsistency({ root, defaultSources: ['fixture'], schemaVersion: 16 });
}

try {
  reset();
  const clean = consistency();
  check('M45-1 clean release metadata passes', clean.every((entry) => entry.pass), clean);

  json('package-lock.json', { name: 'lens', version: '1.2.2', lockfileVersion: 3, packages: { '': { name: 'lens', version: '1.2.2' } } });
  check('M45-2 package/lock drift turns red', consistency().some((entry) => !entry.pass && /lockfile/.test(entry.name)));

  reset();
  write('CHANGELOG.md', '# Changelog\n\n## 1.2.2 — 2026-11-27\n');
  check('M45-3 missing current CHANGELOG entry turns red', consistency().some((entry) => !entry.pass && /CHANGELOG/.test(entry.name)));

  reset();
  write('README.md', '# lens\n\n当前发布：**1.2.2**\n\n工具面只有两个只读工具：`usage_report` 与 `usage_query`。\n');
  check('M45-4 stale README release turns red', consistency().some((entry) => !entry.pass && /README names/.test(entry.name)));

  reset();
  write('src/mcp/usage.mjs', "server.registerTool('usage_report', {});\nserver.registerTool('usage_query', {});\nserver.registerTool('usage_extra', {});\n");
  check('M45-5 MCP registration/documentation drift turns red', consistency().some((entry) => !entry.pass && /MCP/.test(entry.name)));

  reset();
  json('lens.config.example.json', { sources: {} });
  check('M45-6 example config source drift turns red', consistency().some((entry) => !entry.pass && /example config/.test(entry.name)));

  reset();
  write('docs/12-credit-ledger-account-roadmap.md', '> 日期：2026-11-27；代码基线：1.2.3；数据库基线：schema v15。\n');
  check('M45-7 schema baseline drift turns red', consistency().some((entry) => !entry.pass && /database baseline/.test(entry.name)));

  reset();
  const red = runGate({ root, fast: true, defaultSources: ['fixture'], schemaVersion: 16, runner: (script) => ({ pass: script !== 'verify:m10', status: script === 'verify:m10' ? 1 : 0 }) });
  check('M45-8 gate stops non-zero on a failed command', red.ok === false && red.checks.at(-1)?.name === 'verify:m10');

  const green = runGate({ root, fast: true, defaultSources: ['fixture'], schemaVersion: 16, runner: () => ({ pass: true, status: 0 }) });
  check('M45-9 gate passes clean commands and --fast skips render smoke', green.ok === true
    && green.checks.some((entry) => /verify:m20 \(skipped/.test(entry.name)), green.checks);

  const cleanRender = assertRenderHealth({ viewReport: { overview: { text: 10, height: 20, overflow: false } } });
  check('M45-10 clean render health passes', cleanRender.ok === true, cleanRender);
  check('M45-11 injected renderer exception turns red', assertRenderHealth({
    viewReport: { overview: { text: 10, height: 20, overflow: false } }, exceptions: ['boom'],
  }).ok === false);
  check('M45-12 injected horizontal overflow turns red', assertRenderHealth({
    viewReport: { overview: { text: 10, height: 20, overflow: true } },
  }).ok === false);
  check('M45-13 injected console error turns red', assertRenderHealth({
    viewReport: { overview: { text: 10, height: 20, overflow: false } }, consoleErrors: ['boom'],
  }).ok === false);
} catch (error) {
  check('M45 harness completed without throwing', false, { error: String(error?.stack ?? error) });
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

const failed = results.filter((result) => !result.pass);
console.log(JSON.stringify({ ok: failed.length === 0, results }, null, 2));
process.exitCode = failed.length === 0 ? 0 : 1;
