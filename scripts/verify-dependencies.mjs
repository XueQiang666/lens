#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npmCli = process.env.npm_execpath;
const registry = process.env.LENS_AUDIT_REGISTRY ?? 'https://registry.npmjs.org';
const args = ['audit', '--json', `--registry=${registry}`];
const result = spawnSync(npmCli ? process.execPath : npm, npmCli ? [npmCli, ...args] : args, {
  cwd: ROOT,
  encoding: 'utf8',
  shell: !npmCli && process.platform === 'win32',
  timeout: 120000,
  maxBuffer: 16 * 1024 * 1024,
  windowsHide: true,
});
let report = null;
try { report = JSON.parse(result.stdout); } catch { /* network and npm failures are reported below */ }
const vulnerabilities = report?.vulnerabilities ?? {};
const summary = report?.metadata?.vulnerabilities ?? {};
const entries = Object.entries(vulnerabilities).map(([name, value]) => ({
  name,
  severity: value.severity,
  direct: value.isDirect,
  range: value.range,
  fixAvailable: value.fixAvailable,
}));
// npm exits non-zero for moderate advisories too. The release gate blocks
// high/critical; moderate transitive build-tool advisories are recorded but do
// not stop a patch release.
const blocking = Number(summary.critical ?? 0) + Number(summary.high ?? 0);
const output = {
  ok: Boolean(report) && !result.error && blocking === 0,
  blocking,
  status: result.status,
  registry,
  error: result.error?.message ?? null,
  summary,
  packages: entries,
  stderr: result.stderr?.trim().slice(-1000) || null,
};
console.log(JSON.stringify(output, null, 2));
if (!output.ok) process.exitCode = 1;
