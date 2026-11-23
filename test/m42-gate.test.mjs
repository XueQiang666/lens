// M42 门禁自测：矩阵完整性断言必须能红，也必须能绿。
// 冻结点：docs/editor-onboarding-matrix.md 是权威表，本测试只读它 + 生成坏表副本，
// 不改写权威表；坏表副本落在系统临时区，不做删除（运行时的保留策略会拦工作区外删除）。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VERIFY = join(ROOT, 'scripts', 'verify-m42.mjs');
const MATRIX = join(ROOT, 'docs', 'editor-onboarding-matrix.md');

function runVerify(matrixPath) {
  try {
    const stdout = execFileSync(process.execPath, [VERIFY], {
      encoding: 'utf8',
      env: { ...process.env, ...(matrixPath ? { LENS_M42_MATRIX: matrixPath } : {}) },
      timeout: 120000,
    });
    return { status: 0, stdout };
  } catch (error) {
    return { status: error.status ?? 1, stdout: String(error.stdout ?? '') };
  }
}

test('verify:m42 passes on the authoritative matrix', () => {
  const result = runVerify(null);
  assert.equal(result.status, 0, result.stdout.split('\n').filter((line) => line.startsWith('FAIL')).join('\n'));
  assert.match(result.stdout, /verify:m42 \d+\/\d+ checks passed/);
  // 全绿必须是全部检查项通过，不能只是“没崩”
  const summary = result.stdout.match(/verify:m42 (\d+)\/(\d+) checks passed/);
  assert.ok(summary, 'summary line present');
  assert.equal(Number(summary[1]), Number(summary[2]), 'all checks pass');
});

test('verify:m42 fails when a matrix cell loses its status (drift must be red)', () => {
  const source = readFileSync(MATRIX, 'utf8');
  // 挖空 ZCode 的 MCP 格：这正是 M42 A 组第 1 条要消灭的“空格”
  const broken = source.replace(
    /^\| ZCode \| 真机通过 \|/m,
    '| ZCode |  |',
  );
  assert.notEqual(broken, source, 'mutation must actually change the table');
  const dir = mkdtempSync(join(tmpdir(), 'lens-m42-neg-'));
  const brokenPath = join(dir, 'matrix-broken.md');
  writeFileSync(brokenPath, broken, 'utf8');

  const result = runVerify(brokenPath);
  assert.notEqual(result.status, 0, 'an empty status cell must fail the gate');
  assert.match(result.stdout, /FAIL\s+A1\.2/, 'failure names the empty-cell check');
  assert.match(result.stdout, /ZCode\.mcp/, 'failure names the offending cell');
});

test('verify:m42 fails when summary counts drift from the table', () => {
  const source = readFileSync(MATRIX, 'utf8');
  // 只改汇总数字、不动表格：必须被 A1.7 抓到
  const broken = source.replace('| 真机通过 | 10 |', '| 真机通过 | 99 |');
  assert.notEqual(broken, source, 'mutation must actually change the summary');
  const dir = mkdtempSync(join(tmpdir(), 'lens-m42-sum-'));
  const brokenPath = join(dir, 'matrix-summary.md');
  writeFileSync(brokenPath, broken, 'utf8');

  const result = runVerify(brokenPath);
  assert.notEqual(result.status, 0, 'hand-written summary drift must fail the gate');
  assert.match(result.stdout, /FAIL\s+A1\.7/, 'failure names the summary check');
});

test('verify:m42 fails when the pending-cell list falls behind the table', () => {
  const source = readFileSync(MATRIX, 'utf8');
  // 删掉一条清单行：表里那格仍是“代码就绪待重启”，清单却不再提到它 → A1.9 必须红
  const broken = source
    .split('\n')
    .filter((line) => !line.startsWith('| ZCode · 会话钩子 |'))
    .join('\n');
  assert.notEqual(broken, source, 'mutation must actually remove the list row');
  const dir = mkdtempSync(join(tmpdir(), 'lens-m42-gap-'));
  const brokenPath = join(dir, 'matrix-gap.md');
  writeFileSync(brokenPath, broken, 'utf8');

  const result = runVerify(brokenPath);
  assert.notEqual(result.status, 0, 'a stale pending list must fail the gate');
  assert.match(result.stdout, /FAIL\s+A1\.9/, 'failure names the pending-list check');
  assert.match(result.stdout, /ZCode · 会话钩子/, 'failure names the missing cell');
});
