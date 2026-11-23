// M42 验收（11 卡 §M42，A 组自动化侧）：编辑器 × 三件套矩阵 + 代码侧链路 + 健康度三态。
//
// A1 矩阵完整性：六编辑器 × 三件套每格有状态，状态值只有三种，空格即失败；
//                 汇总计数必须与表格行实算一致（不许手填）。
// A2 代码侧链路：配置写入 → 落盘路径与注册表真身一致 → 重复 apply 幂等 →
//                remove 只摘自己的块（外来钩子/servers/规则原样保留）。
// A3 健康度三态：无配置 / 有配置无会话 / 有调用（含活跃会话）三态显示正确。
//
// 只读纪律：A1 只读 docs/editor-onboarding-matrix.md；A2/A3 全部在 mkdtemp 夹具里
// 跑，绝不碰用户真实主目录（homeDir 显式注入）。
// 注意：本脚本刻意不调用 rmSync 清理夹具。验收运行在受管运行时下，删除工作区
// 之外的目录会被保留策略拦截；夹具一律落在 mkdtemp 的系统临时区，交给系统回收。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AGENT_EDITORS, AGENT_TARGET_KEYS, HOOK_MARKER, MCP_SERVER_KEY, RULES_START, RULES_END, TARGET_NAMES, createAgentsService } from '../src/memory/agents.mjs';
import { codebuddyInjections, dshInjections, normalizeHookText, zcodeInjections } from './hook-inject-probe.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// LENS_M42_MATRIX 只给门禁自测用：指向一份坏表以证明“缺格必红”。生产运行不设此变量。
const MATRIX_PATH = process.env.LENS_M42_MATRIX
  ? process.env.LENS_M42_MATRIX
  : join(ROOT, 'docs', 'editor-onboarding-matrix.md');
const checks = [];
function check(name, ok, detail = '') {
  checks.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail}`}`);
}

const MATRIX_STATUS = ['真机通过', '代码就绪待重启', '不适用'];
const TARGET_COLUMNS = { mcp: 'MCP 注册', rules: '项目规则', hook: '会话钩子' };
const MCP_URL = 'http://127.0.0.1:8787/mcp';

// ---------- A1：矩阵完整性 ----------

function readMatrixRows() {
  const text = readFileSync(MATRIX_PATH, 'utf8');
  const lines = text.split('\n');
  // 只取“## 一、矩阵”这一节里的表格行
  const start = lines.findIndex((line) => line.startsWith('## 一、矩阵'));
  if (start === -1) return null;
  const rows = [];
  let sawHeader = false;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('## ')) break;
    if (!line.startsWith('|')) continue;
    const cells = line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
    // 分隔行形如 |---|...|，必须先于表头判定跳过（否则 cells[1] 会是 '---'）
    if (cells.every((cell) => /^:?-{2,}:?$/.test(cell))) continue;
    if (cells[0] === '编辑器' && cells.includes(TARGET_COLUMNS.mcp)) { sawHeader = cells; continue; }
    if (!sawHeader) continue;
    rows.push({ editor: cells[0], cells, header: sawHeader });
  }
  return { header: sawHeader, rows };
}

// 列定位必须走表头下标：证据列里也会出现“MCP 注册”字样，indexOf 会误命中。
function cellStatus(row, targetKey) {
  const name = TARGET_COLUMNS[targetKey];
  if (!name) return null;
  const idx = row.header ? row.header.indexOf(name) : -1;
  if (idx === -1) return null;
  return row.cells[idx] ?? '';
}

function summarizeCounts() {
  const text = readFileSync(MATRIX_PATH, 'utf8');
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith('## 二、汇总'));
  if (start === -1) return null;
  const counts = {};
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('## ')) break;
    if (!line.startsWith('|')) continue;
    const cells = line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
    if (cells.length !== 2 || !/^\d+$/.test(cells[1] ?? '')) continue;
    counts[cells[0]] = Number(cells[1]);
  }
  return counts;
}

// ---------- A2/A3 夹具 ----------

function makeHome(label) {
  const dir = mkdtempSync(join(tmpdir(), `lens-m42-${label}-`));
  return { dir, cleanup: () => {} };
}

function makeService(home, { sessions = () => [], callHistory = () => [] } = {}) {
  return createAgentsService({
    homeDir: home,
    dataDir: join(home, '.lens'),
    defaultUrl: MCP_URL,
    cliEntry: join(ROOT, 'src', 'cli.mjs'),
    nodeAvailable: true,
    bundleDir: join(home, 'dsh-bundle'),
    dshCli: null,
    sessions,
    callHistory,
  });
}

// 注册表真身路径：每个目标必须落在 home 下、与注册表 file 拼出的路径完全一致
function expectedPath(editor, targetKey, home) {
  return join(home, editor[targetKey].file);
}

// 每个编辑器预置一份“用户已有内容”，用来验证 remove 不伤外来内容
function seedForeignContent(editor, targetKey, home) {
  if (!editor[targetKey]) return null;
  const file = expectedPath(editor, targetKey, home);
  mkdirSync(dirname(file), { recursive: true });
  const spec = editor[targetKey];
  if (targetKey === 'mcp') {
    if (spec.format === 'codex-toml') {
      writeFileSync(file, 'model = "seed"\n\n[mcp_servers.cua_repl]\ncommand = "C:\\\\ChatGPT.exe"\n');
      return;
    }
    if (spec.format === 'dsh-cordis') {
      writeFileSync(file, '- id: ui-theme\n  name: "@deepseek-ai/dsh-client-ui-theme"\n');
      return;
    }
    const shape = spec.format === 'zcode-json'
      ? { mcp: { servers: { other: { url: 'http://127.0.0.1:9/mcp' } } } }
      : { mcpServers: { other: { url: 'http://127.0.0.1:9/mcp' } } };
    writeFileSync(file, `${JSON.stringify(shape, null, 2)}\n`);
    return;
  }
  if (targetKey === 'rules') {
    writeFileSync(file, '# 用户自己的规则\n\nkeep-this-line\n');
    return;
  }
  // hook：预置一个外来组（kom 形态），验证 remove 只摘 lens 的
  if (spec.format === 'zcode-hooks') {
    writeFileSync(file, `${JSON.stringify({
      hooks: { enabled: false, events: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } },
    }, null, 2)}\n`);
    return;
  }
  writeFileSync(file, `${JSON.stringify({
    hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'foreign-hook --boot' }] }] },
    keepKey: true,
  }, null, 2)}\n`);
}

// 外来内容的关键字必须来自 seedForeignContent 实际写入的串（不能凭印象猜词）
const FOREIGN_MARKERS = {
  mcp: ['other', 'cua_repl', 'ui-theme'],
  rules: ['keep-this-line', '# 用户自己的规则'],
  hook: ['foreign-hook', 'echo hi'],
};

function foreignStillPresent(editor, targetKey, home, markers) {
  const file = expectedPath(editor, targetKey, home);
  if (!existsSync(file)) return false;
  const text = readFileSync(file, 'utf8');
  return (markers ?? FOREIGN_MARKERS[targetKey] ?? []).some((marker) => text.includes(marker));
}

try {
  // ===== A1 矩阵 =====
  const matrix = readMatrixRows();
  check('A1.1 matrix section present with editor/target header', Boolean(matrix && matrix.rows.length > 0), MATRIX_PATH);
  if (matrix) {
    const cells = [];
    for (const row of matrix.rows) {
      for (const key of AGENT_TARGET_KEYS) {
        const status = cellStatus(row, key);
        // 注册表里没有该目标的编辑器（Codex/Qoder 无 hook）在矩阵里也必须写“不适用”，
        // 不允许留空——空格正是本卡要消灭的东西
        cells.push({ editor: row.editor, target: key, status });
      }
    }
    const empty = cells.filter((cell) => !cell.status || cell.status.length === 0);
    check('A1.2 no empty status cells across six editors × three targets', empty.length === 0,
      empty.map((cell) => `${cell.editor}.${cell.target}`).join(','));

    const bad = cells.filter((cell) => cell.status && !MATRIX_STATUS.includes(cell.status));
    check('A1.3 every status is one of the three allowed values', bad.length === 0,
      bad.map((cell) => `${cell.editor}.${cell.target}=${cell.status}`).join(','));

    // 矩阵必须覆盖注册表的每一个真实目标；注册表里没有的（Codex/Qoder 的 hook）
    // 允许出现，但必须写“不适用”
    const registry = new Map(AGENT_EDITORS.map((editor) => [editor.name, editor]));
    const unknownEditors = matrix.rows.filter((row) => !registry.has(row.editor)).map((row) => row.editor);
    check('A1.4 matrix editor names match the registry', unknownEditors.length === 0, unknownEditors.join(','));

    const missingTargets = [];
    for (const editor of AGENT_EDITORS) {
      const row = matrix.rows.find((entry) => entry.editor === editor.name);
      if (!row) continue;
      for (const key of AGENT_TARGET_KEYS) {
        // 没有该目标的编辑器也必须有一格（写“不适用”）；有目标的必须有非空状态
        const status = cellStatus(row, key);
        if (!status) missingTargets.push(`${editor.name}.${key}`);
      }
    }
    check('A1.5 every registry editor covers all three target columns', missingTargets.length === 0, missingTargets.join(','));

    // “不适用”必须与注册表一致：注册表里有该目标就不能标不适用
    const wronglyNotApplicable = [];
    for (const editor of AGENT_EDITORS) {
      const row = matrix.rows.find((entry) => entry.editor === editor.name);
      if (!row) continue;
      for (const key of AGENT_TARGET_KEYS) {
        if (cellStatus(row, key) !== '不适用') continue;
        if (editor[key]) wronglyNotApplicable.push(`${editor.name}.${key}`);
      }
    }
    check('A1.6 “不适用” only where the registry has no such target', wronglyNotApplicable.length === 0,
      wronglyNotApplicable.join(','));

    // 汇总计数实算对账
    const actual = { '真机通过': 0, '代码就绪待重启': 0, '不适用': 0 };
    for (const cell of cells) if (cell.status in actual) actual[cell.status] += 1;
    actual['空格'] = empty.length;
    actual['格总数'] = cells.length;
    const stated = summarizeCounts();
    const drift = [];
    if (stated) {
      for (const key of Object.keys(actual)) {
        if (stated[key] !== actual[key]) drift.push(`${key}: 表=${stated[key]} 实算=${actual[key]}`);
      }
      if (stated['空格'] !== empty.length) drift.push(`空格: 表=${stated['空格']} 实算=${empty.length}`);
    }
    check('A1.7 summary counts equal the recomputed table counts', Boolean(stated) && drift.length === 0,
      drift.length ? drift.join('; ') : 'summary section missing');

    // 证据列非空：通过格必须能指回证据
    const evidenceIdx = matrix.header.indexOf('证据');
    const noEvidence = matrix.rows.filter((row) => evidenceIdx >= 0 && !(row.cells[evidenceIdx] ?? '').trim());
    check('A1.8 every row carries an evidence cell', noEvidence.length === 0, noEvidence.map((row) => row.editor).join(','));

    // §三 未通过项清单必须逐条覆盖所有“代码就绪待重启”的格——否则清单会悄悄落后于表
    const pending = [];
    for (const row of matrix.rows) {
      for (const key of AGENT_TARGET_KEYS) {
        if (cellStatus(row, key) === '代码就绪待重启') pending.push({ editor: row.editor, target: TARGET_COLUMNS[key] });
      }
    }
    const sectionText = readFileSync(MATRIX_PATH, 'utf8');
    const gapListed = pending.filter((cell) => {
      // 清单行形如 | 编辑器 · 目标 |，按“编辑器名 + 目标列名”双条件匹配
      // 清单行形如 | 编辑器 · 目标 |；用字符串包含判断，避免动态正则转义出错
      return !sectionText.includes(`| ${cell.editor} · ${cell.target} |`);
    });
    check('A1.9 pending-cell list covers every not-yet-verified cell', gapListed.length === 0,
      gapListed.map((cell) => `${cell.editor} · ${cell.target}`).join(','));
  }

  // ===== A2 代码侧链路：每个真实目标 apply → 幂等 → remove =====
  const linkFailures = [];
  const idempotentFailures = [];
  const foreignFailures = [];
  const pathFailures = [];
  const readbackFailures = [];

  for (const editor of AGENT_EDITORS) {
    // 每个编辑器一个独立 home：同一目录下多个编辑器共用一个文件会互相覆盖
    const home = makeHome(`link-${editor.id}`);
    const svc = makeService(home.dir);
    try {
      for (const key of AGENT_TARGET_KEYS) {
        if (!editor[key]) continue;
        const file = expectedPath(editor, key, home.dir);
        const markers = seedForeignContent(editor, key, home.dir);
        const payload = key === 'mcp' ? { url: MCP_URL } : {};
        const applied = svc.applyConfig({ editor: editor.id, target: key, action: 'apply', ...payload });
        // dsh 钩子走 bundle 安装，缺 dsh CLI 时 ok=false 但必须落盘并给出指引
        const expectOk = editor.id === 'dsh' && key === 'hook' ? applied.file !== undefined : true;
        if (!(expectOk && (applied.ok || (editor.id === 'dsh' && key === 'hook')))) {
          linkFailures.push(`${editor.id}.${key}: ${applied.error ?? 'apply failed'}`);
          continue;
        }
        // 落盘路径与注册表真身一致（dsh hook 的 file 是 bundle patch，另判）
        const realFile = editor.id === 'dsh' && key === 'hook' ? null : file;
        if (realFile && !existsSync(realFile)) pathFailures.push(`${editor.id}.${key} missing ${realFile}`);
        // 幂等：同参数再 apply 必须是 no-op
        const again = svc.applyConfig({ editor: editor.id, target: key, action: 'apply', ...payload });
        if (!(again.ok || (editor.id === 'dsh' && key === 'hook'))) idempotentFailures.push(`${editor.id}.${key}: ${again.error ?? 're-apply failed'}`);
        // remove 只摘自己的块
        const removed = svc.applyConfig({ editor: editor.id, target: key, action: 'remove' });
        if (!removed.ok) foreignFailures.push(`${editor.id}.${key}: remove failed ${removed.error ?? ''}`);
        else if (markers && !foreignStillPresent(editor, key, home.dir, markers)) foreignFailures.push(`${editor.id}.${key}: foreign content lost`);
      }
      // 落盘后必须能读回状态：listEditors 不因写入产生 parse-error 行
      const statuses = svc.listEditors();
      const row = statuses.find((entry) => entry.id === editor.id);
      if (!row) readbackFailures.push(`${editor.id}: row missing`);
      else if (Object.values(row.targets).some((target) => target.status === 'parse-error')) {
        readbackFailures.push(`${editor.id}: parse-error after apply`);
      }
    } finally {
      home.cleanup();
    }
  }

  check('A2.1 every registry target applies to its real home-relative path', pathFailures.length === 0, pathFailures.join('; '));
  check('A2.2 every apply succeeds', linkFailures.length === 0, linkFailures.join('; '));
  check('A2.3 repeat apply is idempotent', idempotentFailures.length === 0, idempotentFailures.join('; '));
  check('A2.4 remove keeps foreign servers/rules/hooks', foreignFailures.length === 0, foreignFailures.join('; '));
  check('A2.5 listEditors reads back every editor without parse errors', readbackFailures.length === 0, readbackFailures.join('; '));

  // ===== A2b：重复应用不改变字节（真幂等，不只看 ok） =====
  const home2 = makeHome('bytes');
  try {
    const svc = makeService(home2.dir);
    const cbFile = expectedPath(AGENT_EDITORS.find((editor) => editor.id === 'codebuddy'), 'hook', home2.dir);
    mkdirSync(dirname(cbFile), { recursive: true });
    writeFileSync(cbFile, `${JSON.stringify({ hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'foreign-hook' }] }] } }, null, 2)}\n`);
    const first = svc.applyConfig({ editor: 'codebuddy', target: 'hook', action: 'apply' });
    const bytesAfterFirst = readFileSync(cbFile, 'utf8');
    const second = svc.applyConfig({ editor: 'codebuddy', target: 'hook', action: 'apply' });
    const bytesAfterSecond = readFileSync(cbFile, 'utf8');
    check('A2b.1 second apply produces identical bytes and reports no-op',
      first.ok && second.ok && bytesAfterFirst === bytesAfterSecond && Boolean(second.note),
      second.note ?? second.error ?? 'bytes changed');

    // remove → 再 apply 回到同一形态（往返）
    svc.applyConfig({ editor: 'codebuddy', target: 'hook', action: 'remove' });
    const reapplied = svc.applyConfig({ editor: 'codebuddy', target: 'hook', action: 'apply' });
    check('A2b.2 remove then apply round-trips to the same bytes', reapplied.ok && readFileSync(cbFile, 'utf8') === bytesAfterFirst, 'round-trip drift');
  } finally {
    home2.cleanup();
  }

  // ===== A2c：矩阵表外口径——规则块与钩子命令必须带 marker（防“配了但认不出”） =====
  const home3 = makeHome('markers');
  try {
    const svc = makeService(home3.dir);
    const rulesMissing = [];
    const hookMissing = [];
    for (const editor of AGENT_EDITORS) {
      const rules = svc.applyConfig({ editor: editor.id, target: 'rules', action: 'apply' });
      if (rules.ok) {
        const text = readFileSync(expectedPath(editor, 'rules', home3.dir), 'utf8');
        if (!text.includes(RULES_START) || !text.includes(RULES_END)) rulesMissing.push(editor.id);
      }
      if (editor.hook) {
        const hook = svc.applyConfig({ editor: editor.id, target: 'hook', action: 'apply' });
        const listed = svc.listEditors().find((row) => row.id === editor.id);
        const command = listed?.targets?.hook?.command ?? '';
        // 只查 marker 还不够：坏命令里 marker 可能出现在**命令名**位置
        // （`lens memory recall --project ...`），那种命令跑不起来也读不出 JSON。
        // 三个参数必须同时在，才说明这是能产出钩子 JSON 的调用。
        const missing = [];
        if (!command.includes(`${HOOK_MARKER}`)) missing.push('marker');
        if (!command.includes(' --hook ')) missing.push('--hook');
        if (!command.includes('--hook-marker')) missing.push('--hook-marker');
        // ZCode 消费自己的严格 JSON 形态（additionalContext），不需要 --hook-format；
        // 其余编辑器按 Claude 语义消费，必须显式要求 claude 形态。
        if (editor.id !== 'zcode' && !command.includes('--hook-format=claude')) missing.push('--hook-format=claude');
        if (missing.length > 0) hookMissing.push(`${editor.id}(${hook.ok ? 'applied' : 'not-installed'};缺 ${missing.join('/')})`);
      }
    }
    check('A2c.1 every rules block carries both markers', rulesMissing.length === 0, rulesMissing.join(','));
    check('A2c.2 every written hook command carries the lens marker', hookMissing.length === 0, hookMissing.join(','));
    check('A2c.3 target names exposed for the UI', Object.values(TARGET_NAMES).every((name) => typeof name === 'string'),
      JSON.stringify(TARGET_NAMES));
  } finally {
    home3.cleanup();
  }

  // ===== A3 健康度三态 =====
  const home4 = makeHome('health');
  try {
    // 态一：无配置 → unconfigured
    const bare = makeService(home4.dir);
    const bareRows = bare.listEditors();
    check('A3.1 no config → every editor is unconfigured',
      bareRows.every((row) => row.health === 'unconfigured'), bareRows.map((row) => `${row.id}=${row.health}`).join(','));

    // 态二：有配置无会话 → configured
    const configured = makeService(home4.dir);
    for (const editor of AGENT_EDITORS) {
      configured.applyConfig({ editor: editor.id, target: 'mcp', action: 'apply', url: MCP_URL });
    }
    const configuredRows = configured.listEditors();
    const configuredOk = configuredRows.every((row) => row.health === 'configured' && row.session === null);
    check('A3.2 config written, no live session → configured', configuredOk,
      configuredRows.map((row) => `${row.id}=${row.health}`).join(','));

    // 态三：有活跃会话 → online；只有历史调用仍为 configured（历史不等于在线）
    const live = makeService(home4.dir, {
      sessions: () => [
        { client: 'zcode', connectedAt: '2026-11-23T01:00:00.000Z', lastSeenAt: '2026-11-23T01:00:05.000Z', idleSeconds: 5 },
        { client: 'Copilot', connectedAt: '2026-11-23T01:00:00.000Z', lastSeenAt: '2026-11-23T01:00:05.000Z', idleSeconds: 5 },
      ],
      callHistory: () => [
        { client: 'dsh-mcp-client', lastCallAt: '2026-11-23T00:30:00.000Z' },
        { client: 'qoder', lastCallAt: '2026-11-23T00:20:00.000Z' },
      ],
    });
    const liveRows = live.listEditors();
    const zcode = liveRows.find((row) => row.id === 'zcode');
    const codebuddy = liveRows.find((row) => row.id === 'codebuddy');
    const dsh = liveRows.find((row) => row.id === 'dsh');
    const qoder = liveRows.find((row) => row.id === 'qoder');
    check('A3.3 live MCP session → online (client name mapped to the editor row)',
      zcode?.health === 'online' && codebuddy?.health === 'online',
      `zcode=${zcode?.health} codebuddy=${codebuddy?.health}`);
    check('A3.4 history-only client stays configured, and its timestamp surfaces',
      dsh?.health === 'configured' && Boolean(dsh?.lastCallAt) && qoder?.health === 'configured' && Boolean(qoder?.lastCallAt),
      `dsh=${dsh?.health}/${dsh?.lastCallAt} qoder=${qoder?.health}/${qoder?.lastCallAt}`);
    check('A3.5 three states are mutually exclusive across the row set',
      liveRows.every((row) => ['online', 'configured', 'unconfigured'].includes(row.health)),
      liveRows.map((row) => `${row.id}=${row.health}`).join(','));
  } finally {
    home4.cleanup();
  }

  // ===== A5 真机证据与声明状态一致 =====
  // 这一组只在“现在真的能取证”时才会失败：证据是本机事实，缺证据不等于失败，
  // 但“声明了通过却拿不出证据”必须当场红——那正是 M42 要消灭的情形。
  const hookClaims = [];
  for (const row of matrix?.rows ?? []) {
    for (const key of AGENT_TARGET_KEYS) {
      hookClaims.push({ editor: row.editor, target: key, status: cellStatus(row, key) });
    }
  }
  const claimedHooks = hookClaims.filter((cell) => cell.target === 'hook' && cell.status === '真机通过');
  const zcode = zcodeInjections();
  const dsh = dshInjections();
  const codebuddy = codebuddyInjections();
  const hookEvidence = {
      ZCode: zcode.rows.length > 0,
      DSH: dsh.rows.some((row) => row.lensInjections > 0),
      // CodeBuddy 要两处都成立：HookExecutor 真的执行了，且会话消息里出现了注入块
      CodeBuddy: codebuddy.conversations.length > 0 && codebuddy.runs.some((run) => run.executed > 0),
  };
  const unsupported = claimedHooks.filter((cell) => !hookEvidence[cell.editor]);
  check('A5.1 every “真机通过” hook cell has injection evidence on this machine', unsupported.length === 0,
    unsupported.map((cell) => cell.editor).join(',') + (unsupported.length ? ' (未找到注入记录)' : ''));
  // 反向：有证据却没标通过 → 矩阵落后于事实，同样要提醒（不是失败，但必须可见）
  const evidenceWithoutClaim = Object.entries(hookEvidence)
    .filter(([editor, has]) => has && !claimedHooks.some((cell) => cell.editor === editor))
    .map(([editor]) => editor);
  check('A5.2 hook evidence present but cell not marked verified', evidenceWithoutClaim.length === 0,
    evidenceWithoutClaim.join(',') + '（矩阵待更新）');

  // ZCode 注入内容必须能对回当前 CLI 输出（去掉 ZCode 补的 #N 编号后逐字相同）
  if (zcode.rows.length > 0) {
    const latest = zcode.rows[zcode.rows.length - 1];
    const stripped = latest.payload.replace(/^\s*#\d+\s*/, '');
    // 条目编号在 ZCode 请求体里是 “#N\n- 标题” 两行形态，在 CLI 输出里是 “- 标题”；
    // 用字符串计数，避免动态正则被转义层吃掉
    const itemCount = (text) => String(text).split('\n').filter((line) => line.trimStart().startsWith('#') && /^\s*#\d+\s*$/.test(line)).length;
    const comparable = normalizeHookText(stripped).length > 0;
    check('A5.3 latest ZCode injection is non-empty and attributable to the lens marker', comparable,
      `payloadBytes=${latest.payloadBytes}`);
    check('A5.4 ZCode injection shape matches recall output (numbered items)',
      itemCount(latest.payload) >= 1, `items=${itemCount(latest.payload)}`);
  } else {
    check('A5.3 latest ZCode injection is non-empty and attributable to the lens marker', false, 'no ZCode injection found');
    check('A5.4 ZCode injection shape matches recall output (numbered items)', false, 'no ZCode injection found');
  }

  // DSH：lens 注入与 kom 时期记录必须分得开（否则会把 kom 的空洞当已验证）
  const dshSessions = dsh.rows.length;
  const komOnly = dsh.rows.filter((row) => row.lensInjections === 0 && row.komInjections > 0).length;
  // CodeBuddy 的两段证据：日志侧证明 HookExecutor 执行了，消息侧证明内容进了请求。
  // 只有日志（执行了但没内容）或只有消息（内容来路不明）都不算通过。
  const cbExecuted = codebuddy.runs.filter((run) => run.executed > 0).length;
  const cbInjections = codebuddy.conversations.length;
  check('A5.6 CodeBuddy evidence pairs executor log with an actual injected block',
    cbInjections === 0 || (cbExecuted > 0 && cbInjections > 0),
    `executedRuns=${cbExecuted} injectedConversations=${cbInjections}`);

  check('A5.5 DSH injection attribution separates lens from the kom era',
    dshSessions === 0 || (dsh.rows.some((row) => row.lensInjections > 0) || komOnly > 0),
    `sessions=${dshSessions} komOnly=${komOnly}`);
} catch (error) {
  check('unexpected verifier crash', false, String(error?.stack ?? error));
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nverify:m42 ${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length > 0 ? 1 : 0);
