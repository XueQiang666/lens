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

// 从权威表实算“真机通过”的格数，避免测试里硬编码数字随矩阵更新而失效
function countVerifiedCells() {
  const lines = readFileSync(MATRIX, 'utf8').split('\n');
  const start = lines.findIndex((line) => line.startsWith('## 一、矩阵'));
  let header = null;
  let count = 0;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('## ')) break;
    if (!line.startsWith('|')) continue;
    const cells = line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
    if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue;
    if (cells[0] === '编辑器') { header = cells; continue; }
    if (!header) continue;
    for (const name of ['MCP 注册', '项目规则', '会话钩子']) {
      const col = header.indexOf(name);
      if (col > 0 && cells[col] === '真机通过') count += 1;
    }
  }
  return count;
}

// 找第一条“代码就绪待重启”的钩子格在未通过清单里的行前缀
function firstPendingHookRow() {
  const lines = readFileSync(MATRIX, 'utf8').split('\n');
  const start = lines.findIndex((line) => line.startsWith('## 一、矩阵'));
  let header = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('## ')) break;
    if (!line.startsWith('|')) continue;
    const cells = line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
    if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue;
    if (cells[0] === '编辑器') { header = cells; continue; }
    if (!header) continue;
    const idx = header.indexOf('会话钩子');
    if (idx > 0 && cells[idx] === '代码就绪待重启') return `| ${cells[0]} · 会话钩子 |`;
  }
  return null;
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
  // 把汇总里的“真机通过”改成明显错误的值，只动汇总、不动表格：必须被 A1.7 抓到
  const wrong = countVerifiedCells() + 7;
  const broken = source
    .split('\n')
    .map((line) => (line.startsWith('| 真机通过 |') ? `| 真机通过 | ${wrong} |` : line))
    .join('\n');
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
  // 删掉一条真实的待验证清单行：表里那格仍是“代码就绪待重启”，清单却不再提到它 → A1.9 必须红
  const rowPrefix = firstPendingHookRow();
  assert.ok(rowPrefix, 'the matrix must contain at least one pending hook cell for this test');
  const broken = source
    .split('\n')
    .filter((line) => !line.startsWith(rowPrefix))
    .join('\n');
  assert.notEqual(broken, source, 'mutation must actually remove the list row');
  const dir = mkdtempSync(join(tmpdir(), 'lens-m42-gap-'));
  const brokenPath = join(dir, 'matrix-gap.md');
  writeFileSync(brokenPath, broken, 'utf8');

  const result = runVerify(brokenPath);
  assert.notEqual(result.status, 0, 'a stale pending list must fail the gate');
  assert.match(result.stdout, /FAIL\s+A1\.9/, 'failure names the pending-list check');
  // 失败信息里必须点名被删掉的那一格（列表格式为“编辑器 · 会话钩子”）
  const removedEditor = rowPrefix.replace(/^\| /, '').replace(/ · 会话钩子 \|$/, '');
  assert.match(result.stdout, new RegExp(`${removedEditor} · 会话钩子`), 'failure names the missing cell');
});

test('verify:m42 fails when a hook cell claims on-device evidence it does not have', () => {
  const source = readFileSync(MATRIX, 'utf8');
  // Claude Code 在本机没有钩子注入记录；把它伪标为“真机通过”，A5.1 必须红
  // 按“|”拆列，只改“会话钩子”那一列（第 3 列），其余原样拼回
  const broken = source
    .split('\n')
    .map((line) => {
      if (!line.startsWith('| Claude Code |')) return line;
      const cells = line.split('|');
      // cells[0] 是行首空串，cells[1]=编辑器、cells[2]=MCP、cells[3]=规则、cells[4]=钩子
      cells[4] = ' 真机通过 ';
      return cells.join('|');
    })
    .join('\n');
  assert.notEqual(broken, source, 'mutation must actually change the Claude Code row');
  const dir = mkdtempSync(join(tmpdir(), 'lens-m42-claim-'));
  const brokenPath = join(dir, 'matrix-claim.md');
  writeFileSync(brokenPath, broken, 'utf8');

  const result = runVerify(brokenPath);
  assert.notEqual(result.status, 0, 'a claim without evidence must fail the gate');
  assert.match(result.stdout, /FAIL\s+A5\.1/, 'failure names the on-device-evidence check');
  assert.match(result.stdout, /Claude Code/, 'failure names the unsupported editor');
});
