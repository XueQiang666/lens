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
const output = {
  ok: result.status === 0 && Boolean(report) && !result.error,
  status: result.status,
  registry,
  error: result.error?.message ?? null,
  summary,
  packages: entries,
  stderr: result.stderr?.trim().slice(-1000) || null,
};
console.log(JSON.stringify(output, null, 2));
if (!output.ok) process.exitCode = 1;
