// 智能体页的编辑器接入面：把记忆中心三件套（mcpServers 注册、项目规则片段、
// SessionStart hook）写进/移出各编辑器的本机配置文件。路径全部来自本模块的
// 注册表（不接受页面传路径，无目录穿越面）；每次实际写入前先备份到
// <dataDir>/backups/editor-configs/，JSON/TOML/Markdown 都走原子替换
// （tmp + rename），解析失败的既有配置一律拒绝写入而不是覆盖。
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { ensureBundleFiles, installDshBundle, readBundleStatus, resolveDshCli, DSH_BUNDLE_NAME } from './dsh-bundle.mjs';

const MCP_SERVER_KEY = 'lens-memory';
const RULES_START = '<!-- lens-memory:start -->';
const RULES_END = '<!-- lens-memory:end -->';
const HOOK_MARKER = 'lens memory recall';

const DEFAULT_RULES = [
  '## 记忆中心',
  '',
  '回答以下问题之前，先调用 lens-memory 的 memory_search 工具：',
  '- “之前/上次/历史上我们是怎么做的”',
  '- 决策原因、约定、口径（“为什么这么定”）',
  '- 项目事实（部署方式、配置位置、负责人）',
  '',
  '需要记住长期有效的事实（决策、约定、偏好、项目事实）时，用 memory_save：',
  '一条事实一次调用；标题写祈使句（如 “deploy: docker compose 单机”）；',
  '正文带足够上下文能独立成立；不要存聊天记录、密钥、令牌。',
  '',
  '任务收尾（会话将结束 / 用户说“先到这”）时更新接力棒：',
  '用 memory_list（kind=relay）找到本项目的接力棒条目（pinned），',
  'memory_update 正文为“焦点 + 下一步”；没有就 memory_save 新建（kind=relay、tags 含 relay、pin 置真）。',
  '接力棒只放进度与下一步；长期事实另走 memory_save，同一事实不双写。',
].join('\n');

const DEFAULT_HOOK_COMMAND = `${HOOK_MARKER} --project "$PWD" "本项目约定与历史决策" || true`;

// M40 免系统 Node：hook 运行器三级回退。
// ① 系统 node 在 PATH → `node "<entry>"`（现网形态，零迁移）；
// ② 系统 node 缺失但 serve 由内置 runtime 拉起（LENS_RUNTIME_EXE 注入）→ 写
//    ~/.lens/bin/lens-node.cmd|sh 垫片（内容 = ELECTRON_RUN_AS_NODE=1 + 内置 exe），
//    hook 命令指向垫片——cmd/PowerShell/POSIX shell 都能执行 .cmd/.sh 文件；
// ③ 两者皆无 → `lens …`（全局安装 bin；其 shebang 仍需 node，属已知边界）。
function systemNodeOnPath() {
  try {
    const run = spawnSync('node', ['--version'], { encoding: 'utf8', timeout: 5000 });
    return run.status === 0;
  } catch {
    return false;
  }
}

function writeRuntimeShim(home, runtimeExe, platform = process.platform) {
  const binDir = join(home, '.lens', 'bin');
  mkdirSync(binDir, { recursive: true });
  const quoted = `"${runtimeExe.replaceAll('"', '')}"`;
  if (platform === 'win32') {
    const shim = join(binDir, 'lens-node.cmd');
    writeFileSync(shim, `@echo off\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n${quoted} %*\r\n`);
    return shim;
  }
  const shim = join(binDir, 'lens-node.sh');
  writeFileSync(shim, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${quoted} "$@"\n`);
  return shim;
}

function hookLauncherPrefix({ cliEntry, runtimeExe, home, nodeAvailable }) {
  if (!cliEntry) return 'lens';
  const hasNode = nodeAvailable ?? systemNodeOnPath();
  if (hasNode) return `node "${cliEntry}"`;
  if (runtimeExe) {
    const shim = writeRuntimeShim(home, runtimeExe);
    return `"${shim}" "${cliEntry}"`;
  }
  return 'lens';
}

// ZCode 的默认钩子命令：项目目录用 ${ZCODE_PROJECT_DIR} 模板变量（ZCode 自己展开，
// 不依赖 hook 所经 shell 的 $PWD）；--hook 让 recall 输出 ZCode 严格 JSON
// （additionalContext）；标记串经 --hook-marker 传入——命令本体以运行器前缀开头，
// 不带 "lens memory recall" 字样，lens 只认带该标记的组
function buildZcodeHookCommand(launcher) {
  return `${launcher} memory recall --hook --project "\${ZCODE_PROJECT_DIR}" --hook-marker "${HOOK_MARKER}" "本项目约定与历史决策"`;
}

// dsh 钩子桥按 Claude Code 语义消费输出：--hook-format=claude 输出
// {continue, hookSpecificOutput.additionalContext}（kom boot 同形态 2026-11-18
// 桌面版实测注入成立）。dsh 的钩子经 PowerShell 执行：不用 bash 专属的 || true。
function buildDshHookCommand(launcher) {
  return `${launcher} memory recall --hook --hook-format=claude --project "$PWD" --hook-marker "${HOOK_MARKER}" "本项目约定与历史决策"`;
}

// CodeBuddy 的钩子由 genie 在插件/用户钩子层执行：项目目录以环境变量
// CODEBUDDY_PROJECT_DIR 注入（genie 源码实证），不是命令模板——`${...}` 在
// Windows cmd 下不展开，所以命令不带变量，由 CLI 读环境变量（--project-env），
// 跨 shell 可靠。输出按 Claude 语义消费。
function buildCodeBuddyHookCommand(launcher) {
  return `${launcher} memory recall --hook --hook-format=claude --project-env CODEBUDDY_PROJECT_DIR --hook-marker "${HOOK_MARKER}" "本项目约定与历史决策"`;
}

// Claude Code 的 SessionStart 钩子：与 dsh 桥同一消费语义（读
// hookSpecificOutput.additionalContext），项目目录用 $PWD。
// 2026-11-23 修 D21：此前 claude 没有专属构造函数，落到了 DEFAULT_HOOK_COMMAND
// ——那条命令是裸 `lens memory recall`，既依赖 PATH 上的 lens（本机实测
// command not found），又缺 --hook / --hook-format / --hook-marker：跑不起来，
// 且即便跑起来也只输出纯文本，Claude Code 读不到 hookSpecificOutput。
// 尾部不用 bash 专属的 `|| true`（Claude Code 在 Windows 上可能经 cmd 执行，
// 且失败本就应显式可见，不该被静默吞掉）。
function buildClaudeHookCommand(launcher) {
  return `${launcher} memory recall --hook --hook-format=claude --project "$PWD" --hook-marker "${HOOK_MARKER}" "本项目约定与历史决策"`;
}

// 编辑器注册表：file 相对用户主目录。clients 是 MCP initialize
// clientInfo.name 的预期取值（小写匹配），用于把 /mcp 活跃会话对回编辑器行。
// L-4（审计 2026-11-22）：target 合法性判断必须有白名单——原来的 truthy 检查
// 让 target:'id'/'name'/'clients' 过守卫，进 editorPath 后 join(home, undefined)
// 炸 TypeError（H-1 的同根触发面）。
export const AGENT_TARGET_KEYS = ['mcp', 'rules', 'hook'];

export const AGENT_EDITORS = [
  {
    id: 'zcode', name: 'ZCode', clients: ['zcode'],
    mcp: { file: '.zcode/cli/config.json', format: 'zcode-json' },
    rules: { file: '.zcode/AGENTS.md' },
    // zcode 的钩子与 mcp 同文件：事件嵌在 hooks.events.<Event> 下，且配置钩子
    // 默认停用（必须 hooks.enabled: true 才会跑），读写走 zcode-hooks 分路
    hook: { file: '.zcode/cli/config.json', format: 'zcode-hooks' },
  },
  {
    id: 'claude', name: 'Claude Code', clients: ['claude-code', 'claude', 'claude-cli'],
    mcp: { file: '.claude.json', format: 'claude-json' },
    rules: { file: '.claude/CLAUDE.md' },
    hook: { file: '.claude/settings.json', format: 'claude-hooks' },
  },
  {
    id: 'codex', name: 'Codex CLI', clients: ['codex'],
    mcp: { file: '.codex/config.toml', format: 'codex-toml' },
    rules: { file: '.codex/AGENTS.md' },
  },
  {
    id: 'qoder', name: 'Qoder', clients: ['qoder', 'qoder-cn'],
    mcp: { file: '.qoder/mcp.json', format: 'generic-json' },
    rules: { file: '.qoder/AGENTS.md' },
  },
  {
    id: 'codebuddy', name: 'CodeBuddy', clients: ['codebuddy', 'copilot'],
    // 桌面端（genie 扩展）的 MCP 管理器读 <userData>/connectors/mcp.json 与
    // <workspace>/.mcp.json；~/.codebuddy/mcp.json 是 CLI 的位置，桌面端不读
    // （2026-11-23 实证：写 ~/.codebuddy 后桌面端全程无连接，genie 扩展源码确认）。
    // 它的 MCP initialize 自报 clientInfo.name = "Copilot"（genie 沿用上游脚手架名），
    // 2026-11-23 真机名册实测。
    mcp: { file: 'AppData/Roaming/CodeBuddy CN/connectors/mcp.json', format: 'generic-json' },
    // 用户规则 = <home>/.codebuddy/rules/RULE.mdc（带 frontmatter 的 always-apply
    // 规则文件）；旧口径 .codebuddy/AGENTS.md 桌面端不读（2026-11-23 真机实证）。
    rules: { file: '.codebuddy/rules/RULE.mdc' },
    // 钩子与 kom 同通道：CodeBuddy（genie）读 settings.json 顶层 hooks 段，
    // 优先解析 hookSpecificOutput.additionalContext（2026-11-23 扩展源码实证）。
    // 不需要插件市场——应用即写本文件，重启 CodeBuddy 生效。
    hook: { file: '.codebuddy/settings.json', format: 'codebuddy-hooks' },
  },
  {
    id: 'dsh', name: 'DSH', clients: ['dsh'],
    // 2026-11-22 用户实证：dsh 有钩子桥插件（dsh-hooks-claude-code 按 configPath 读
    // Claude 格式 hooks JSON）与原生 MCP client（cordis.patch.yml 的 insert 行，支持
    // streamable-http）——M35 的“dsh 只保留规则目标”口径就此补全。cordis 文本节切片，
    // 不引 YAML 解析器；钩子文件是本服务独占文件，沿用 Claude 组结构读写。
    mcp: { file: '.dsh/profiles/desktop/cordis.patch.yml', format: 'dsh-cordis' },
    rules: { file: '.dsh/AGENTS.md' },
    hook: { file: '.dsh/profiles/desktop/lens-hooks.json', format: 'dsh-hooks' },
  },
];

const TARGET_NAMES = { mcp: 'MCP 注册', rules: '项目规则', hook: '会话 Hook' };

function resolveHome(path) {
  if (path.startsWith('~')) return join(homedir(), path.slice(1));
  return resolve(path);
}

function stampNow() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function atomicWrite(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.lens-agents-tmp-${process.pid}`);
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, file);
}

function backupFile(dataDir, editorId, file) {
  if (!existsSync(file)) return null;
  const dir = join(dataDir, 'backups', 'editor-configs');
  mkdirSync(dir, { recursive: true });
  const base = file.split(/[\\/]/).pop();
  const target = join(dir, `${editorId}-${base}.${stampNow()}.bak`);
  copyFileSync(file, target);
  return target;
}

// 尾部空白收敛成单个换行（TOML/Markdown 切片后统一走这里）
function withFinalNewline(text) {
  return `${text.replace(/\s+$/, '')}\n`;
}

// ---------- JSON 配置（zcode / claude / 通用 mcpServers） ----------

function readJson(file) {
  if (!existsSync(file)) return { exists: false, data: {} };
  const raw = readFileSync(file, 'utf8');
  try {
    return { exists: true, data: raw.trim() ? JSON.parse(raw) : {} };
  } catch (error) {
    return { exists: true, data: null, error: String(error?.message ?? error) };
  }
}

function readMcpUrlFromJson(data, format) {
  try {
    if (format === 'zcode-json') return data?.mcp?.servers?.[MCP_SERVER_KEY]?.url ?? null;
    return data?.mcpServers?.[MCP_SERVER_KEY]?.url ?? null;
  } catch {
    return null;
  }
}

function writeMcpJson({ data, format, action, url }) {
  const ensureMap = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
  if (format === 'zcode-json') {
    // zcode 的注册表嵌一层 mcp.servers（其余键原样保留）
    data.mcp = ensureMap(data.mcp);
    data.mcp.servers = ensureMap(data.mcp.servers);
    if (action === 'apply') data.mcp.servers[MCP_SERVER_KEY] = { type: 'http', url };
    else delete data.mcp.servers[MCP_SERVER_KEY];
    return;
  }
  if (format === 'claude-json') {
    // ~/.claude.json 的 mcpServers 在顶层；条目带 type（Claude Code 的 http 形态）
    data.mcpServers = ensureMap(data.mcpServers);
    if (action === 'apply') data.mcpServers[MCP_SERVER_KEY] = { type: 'http', url };
    else delete data.mcpServers[MCP_SERVER_KEY];
    return;
  }
  // 通用形态（Qoder / CodeBuddy 等）：{ mcpServers: { name: { url } } }，与 README 片段一致
  data.mcpServers = ensureMap(data.mcpServers);
  if (action === 'apply') data.mcpServers[MCP_SERVER_KEY] = { url };
  else delete data.mcpServers[MCP_SERVER_KEY];
}

// ---------- cordis.patch.yml（dsh，文本节切片，不引 YAML 解析器） ----------

const CORDIS_START = '# lens-memory:start';
const CORDIS_END = '# lens-memory:end';

// 本服务在 cordis 补丁层里是一个完整块：钩子桥插件行（configPath 指向本服务的
// dsh 的 MCP 注册：cordis 补丁块（streamable-http 的 MCP client 行）。块由注释
// 标记界定，apply 原位替换、remove 整块摘除，用户其余补丁行不动。钩子桥不走
// 这里——desktop profile 由 dsh 自己组合，钩子经 content-only bundle 安装
// （见 dsh-bundle.mjs 与 hook 目标分支）。
function buildDshCordisBlock(url) {
  return [
    CORDIS_START,
    '- insert:',
    '    - id: lens-mcp-client',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: lens-memory',
    '        transport: streamable-http',
    `        url: "${url}"`,
    CORDIS_END,
  ].join('\n');
}

function spliceDshCordis(raw, { action, url }) {
  const pattern = new RegExp(`${CORDIS_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${CORDIS_END}\\n?`, 'g');
  const stripped = raw.replace(pattern, '').replace(/\n{3,}/g, '\n\n');
  if (action !== 'apply') return stripped;
  const block = buildDshCordisBlock(url);
  return `${stripped.replace(/\s+$/, '')}\n\n${block}\n`;
}

function readMcpUrlFromCordis(raw) {
  const match = raw.match(new RegExp(`${CORDIS_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${CORDIS_END}`));
  if (!match) return null;
  return match[0].match(/url: "([^"]+)"/)?.[1] ?? null;
}

// ---------- TOML 配置（codex config.toml，文本节切片，不引 TOML 解析器） ----------

const CODEX_HEADER = /^\[mcp_servers\."lens-memory"\]\s*$/;
const TOML_ANY_HEADER = /^\[/;

function codexSectionBounds(lines) {
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (CODEX_HEADER.test(lines[i])) { start = i; break; }
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (TOML_ANY_HEADER.test(lines[i])) { end = i; break; }
  }
  return { start, end };
}

function readMcpUrlFromToml(lines) {
  const bounds = codexSectionBounds(lines);
  if (!bounds) return null;
  for (let i = bounds.start + 1; i < bounds.end; i += 1) {
    const match = lines[i].match(/^url\s*=\s*"([^"]+)"/);
    if (match) return match[1];
  }
  return null;
}

function spliceCodexToml(raw, { action, url }) {
  const lines = raw.split('\n');
  const bounds = codexSectionBounds(lines);
  if (action === 'remove') {
    if (!bounds) return raw;
    lines.splice(bounds.start, bounds.end - bounds.start);
    return withFinalNewline(lines.join('\n'));
  }
  const section = [`[mcp_servers."${MCP_SERVER_KEY}"]`, `url = "${url}"`, ''];
  if (bounds) {
    lines.splice(bounds.start, bounds.end - bounds.start, ...section);
    return withFinalNewline(lines.join('\n'));
  }
  // 追加到文末：与上一个表之间留一个空行
  return `${withFinalNewline(lines.join('\n'))}\n${section.join('\n')}`;
}

// ---------- 项目规则片段（marker 块） ----------

function rulesBounds(lines) {
  const startIdx = lines.findIndex((line) => line.trim() === RULES_START);
  if (startIdx === -1) return null;
  let endIdx = startIdx;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === RULES_END) { endIdx = i; break; }
  }
  return { startIdx, endIdx };
}

function spliceRules(raw, { action, content }) {
  const lines = raw.split('\n');
  const bounds = rulesBounds(lines);
  if (!bounds) {
    if (action === 'remove') return raw;
    const trimmed = raw.replace(/\s+$/, '');
    return `${trimmed ? `${trimmed}\n\n` : ''}${RULES_START}\n${content.trim()}\n${RULES_END}\n`;
  }
  if (action === 'remove') {
    lines.splice(bounds.startIdx, bounds.endIdx - bounds.startIdx + 1);
    return withFinalNewline(lines.join('\n'));
  }
  const block = [RULES_START, content.trim(), RULES_END];
  lines.splice(bounds.startIdx, bounds.endIdx - bounds.startIdx + 1, ...block);
  return withFinalNewline(lines.join('\n'));
}

function readRulesContent(raw) {
  const bounds = rulesBounds(raw.split('\n'));
  if (!bounds) return null;
  return raw.split('\n').slice(bounds.startIdx + 1, bounds.endIdx).join('\n').trim() || null;
}

// ---------- Claude Code hooks（settings.json 的 SessionStart 组） ----------

function readHookCommand(data, format) {
  const groups = format === 'zcode-hooks' ? data?.hooks?.events?.SessionStart : data?.hooks?.SessionStart;
  if (!Array.isArray(groups)) return null;
  for (const group of groups) {
    for (const hook of group?.hooks ?? []) {
      if (typeof hook?.command === 'string' && hook.command.includes(HOOK_MARKER)) return hook.command;
    }
  }
  return null;
}

function writeClaudeHooks({ data, action, command, matcher = null, timeout = null }) {
  if (data.hooks === undefined || data.hooks === null || typeof data.hooks !== 'object') data.hooks = {};
  const groups = Array.isArray(data.hooks.SessionStart) ? data.hooks.SessionStart : [];
  // 只动命令带本服务标记的组，用户的其余 hook（含 matcher 组）原样保留
  const kept = groups.filter((group) => !(group?.hooks ?? []).some((hook) => typeof hook?.command === 'string' && hook.command.includes(HOOK_MARKER)));
  if (action === 'apply') {
    const entry = { type: 'command', command };
    if (timeout) entry.timeout = timeout;
    kept.push(matcher ? { matcher, hooks: [entry] } : { hooks: [entry] });
  }
  if (kept.length > 0) data.hooks.SessionStart = kept;
  else delete data.hooks.SessionStart;
  if (action === 'remove' && Object.keys(data.hooks).length === 0) delete data.hooks;
}

// zcode：事件嵌一层 hooks.events.<Event>，且配置钩子默认停用——apply 时把
// hooks.enabled 打开；remove 不关它（用户可能还有别的配置钩子在跑）
function writeZcodeHooks({ data, action, command }) {
  if (data.hooks === undefined || data.hooks === null || typeof data.hooks !== 'object' || Array.isArray(data.hooks)) data.hooks = {};
  const hooks = data.hooks;
  if (action === 'apply') hooks.enabled = true;
  const events = hooks.events && typeof hooks.events === 'object' && !Array.isArray(hooks.events) ? hooks.events : {};
  const groups = Array.isArray(events.SessionStart) ? events.SessionStart : [];
  const kept = groups.filter((group) => !(group?.hooks ?? []).some((hook) => typeof hook?.command === 'string' && hook.command.includes(HOOK_MARKER)));
  if (action === 'apply') kept.push({ hooks: [{ type: 'command', command }] });
  if (kept.length > 0) events.SessionStart = kept;
  else delete events.SessionStart;
  if (Object.keys(events).length > 0) hooks.events = events;
  else delete hooks.events;
  if (action === 'remove' && Object.keys(data.hooks).length === 0) delete data.hooks;
}

// ---------- 服务 ----------

export function createAgentsService({ homeDir = null, dataDir, defaultUrl = null, cliEntry = null, runtimeExe = null, nodeAvailable = null, sessions = () => [], callHistory = () => [], bundleDir = null, dshCli } = {}) {
  const home = homeDir ? resolve(homeDir) : homedir();
  const backupsRoot = resolve(dataDir);
  // zcode 默认命令带上本机 lens 入口与最优运行器（lens 未必在 PATH 上；系统
  // node 缺失时写内置 runtime 垫片，见 hookLauncherPrefix）；没有入口就退回
  // `lens memory recall`（等价于全局安装形态）
  const launcher = hookLauncherPrefix({ cliEntry, runtimeExe, home, nodeAvailable });
  const zcodeHookDefault = buildZcodeHookCommand(launcher);
  const dshHookDefault = buildDshHookCommand(launcher);
  const codebuddyHookDefault = buildCodeBuddyHookCommand(launcher);
  const claudeHookDefault = buildClaudeHookCommand(launcher);
  const editorDefaultHook = (editor) => {
    if (editor.hook?.format === 'zcode-hooks') return zcodeHookDefault;
    if (editor.hook?.format === 'dsh-hooks') return dshHookDefault;
    if (editor.hook?.format === 'codebuddy-hooks') return codebuddyHookDefault;
    if (editor.hook?.format === 'claude-hooks') return claudeHookDefault;
    return DEFAULT_HOOK_COMMAND;
  };
  // dsh 钩子桥以 content-only bundle 交付：bundle 目录随 lens 仓库走
  // （src/../dsh-bundle），安装由 dsh CLI 完成。测试可注入目录与 CLI。
  const resolvedBundleDir = bundleDir ?? (cliEntry ? join(dirname(cliEntry), '..', 'dsh-bundle') : null);
  const resolvedDshCli = dshCli === undefined ? resolveDshCli() : dshCli;

  const editorPath = (editor, targetKey) => {
    const target = editor[targetKey];
    // 注册表路径强制解析进主目录，杜绝路径注入
    return target ? join(home, target.file) : null;
  };

  function targetStatus(targetKey, editor) {
    const file = editorPath(editor, targetKey);
    if (!file) return null;
    const spec = editor[targetKey];
    const exists = existsSync(file);
    if (!exists) {
      if (targetKey === 'mcp') return { file, status: 'missing-file', url: null, exists: false };
      if (targetKey === 'rules') return { file, status: 'missing-file', content: null, exists: false };
      return { file, status: 'missing-file', command: null, exists: false, defaultCommand: editorDefaultHook(editor) };
    }
    if (targetKey === 'mcp') {
      if (spec.format === 'codex-toml') {
        const url = readMcpUrlFromToml(readFileSync(file, 'utf8').split('\n'));
        return { file, status: url ? 'applied' : 'not-applied', url, exists: true };
      }
      if (spec.format === 'dsh-cordis') {
        const url = readMcpUrlFromCordis(readFileSync(file, 'utf8'));
        return { file, status: url ? 'applied' : 'not-applied', url, exists: true };
      }
      const parsed = readJson(file);
      if (parsed.error) return { file, status: 'parse-error', error: parsed.error, url: null, exists: true };
      const url = readMcpUrlFromJson(parsed.data, spec.format);
      return { file, status: url ? 'applied' : 'not-applied', url, exists: true };
    }
    if (targetKey === 'rules') {
      const content = readRulesContent(readFileSync(file, 'utf8'));
      return { file, status: content ? 'applied' : 'not-applied', content, exists: true };
    }
    const parsed = readJson(file);
    if (parsed.error) return { file, status: 'parse-error', error: parsed.error, command: null, exists: true };
    if (spec.format === 'zcode-hooks') {
      // 命令在且 runner 显式 enabled 才算已应用（zcode 配置钩子默认停用，
      // 只写命令不打开 enabled 是“看着配了、实际不跑”）
      const command = readHookCommand(parsed.data, spec.format);
      const applied = command !== null && parsed.data?.hooks?.enabled === true;
      return { file, status: applied ? 'applied' : 'not-applied', command, exists: true, defaultCommand: editorDefaultHook(editor) };
    }
    if (spec.format === 'dsh-hooks') {
      // dsh 钩子由 bundle 安装承载：命令写进钩子文件还不够——bundle 必须已 link
      // 进 desktop profile 且 patch 仍启用，重启后才会真的执行。
      const command = readHookCommand(parsed.data, spec.format);
      const bundle = resolvedBundleDir
        ? readBundleStatus({ home, bundleDir: resolvedBundleDir, hookConfigPath: file })
        : null;
      const applied = command !== null && bundle?.installed === true && bundle.enabled === true;
      return {
        file: bundle?.patchFile ?? file,
        status: applied ? 'applied' : 'not-applied',
        command,
        bundle,
        exists: true,
        defaultCommand: editorDefaultHook(editor),
      };
    }
    const command = readHookCommand(parsed.data, spec.format);
    return { file, status: command ? 'applied' : 'not-applied', command, exists: true, defaultCommand: editorDefaultHook(editor) };
  }

  function matchEditor(entry, editor) {
    const client = String(entry?.client ?? '').toLowerCase();
    return editor.clients.includes(client) || editor.clients.some((expected) => client.includes(expected));
  }

  function listEditors() {
    const live = sessions();
    const history = callHistory();
    return AGENT_EDITORS.map((editor) => {
      const targets = {};
      for (const key of AGENT_TARGET_KEYS) {
        const status = targetStatus(key, editor);
        if (status) targets[key] = status;
      }
      const applied = Object.values(targets).some((target) => target.status === 'applied');
      const session = live.find((entry) => matchEditor(entry, editor)) ?? null;
      const lastCall = history.find((entry) => matchEditor(entry, editor)) ?? null;
      return {
        id: editor.id,
        name: editor.name,
        targets,
        session,
        lastCallAt: lastCall?.lastCallAt ?? null,
        health: session ? 'online' : applied ? 'configured' : 'unconfigured',
      };
    });
  }

  function applyConfig({ editor: editorId, target, action, url = null, content = null, command = null } = {}) {
    const editor = AGENT_EDITORS.find((entry) => entry.id === editorId);
    if (!editor) return { ok: false, error: `unknown editor: ${editorId ?? '(missing)'}` };
    if (!AGENT_TARGET_KEYS.includes(target)) return { ok: false, error: `unknown target: ${target ?? '(missing)'}` };
    if (!editor[target]) return { ok: false, error: `editor ${editorId} has no ${target} target` };
    if (action !== 'apply' && action !== 'remove') return { ok: false, error: `unknown action: ${action ?? '(missing)'}` };
    const file = editorPath(editor, target);
    const spec = editor[target];

    if (target === 'mcp') {
      let targetUrl = null;
      if (action === 'apply') {
        const trimmed = String(url ?? '').trim();
        let parsed;
        try {
          parsed = new URL(trimmed);
        } catch {
          return { ok: false, error: 'url 格式无效（需要 http/https URL）' };
        }
        if (!['http:', 'https:'].includes(parsed.protocol)) return { ok: false, error: 'url 协议必须是 http/https' };
        targetUrl = trimmed;
      }
      if (spec.format === 'codex-toml') {
        const raw = existsSync(file) ? readFileSync(file, 'utf8') : '';
        const current = readMcpUrlFromToml(raw.split('\n'));
        if (action === 'apply' ? current === targetUrl : current === null) {
          return { ok: true, file, status: current ? 'applied' : 'not-applied', note: '目标状态已达成，未改动' };
        }
        const backup = backupFile(backupsRoot, editor.id, file);
        atomicWrite(file, spliceCodexToml(raw, { action, url: targetUrl }));
        return { ok: true, file, status: action === 'apply' ? 'applied' : 'not-applied', backup };
      }
      if (spec.format === 'dsh-cordis') {
        // cordis 补丁块只承载 MCP client 行；钩子桥以 bundle 安装交付（见 hook 分支）
        const raw = existsSync(file) ? readFileSync(file, 'utf8') : '';
        const current = readMcpUrlFromCordis(raw);
        if (action === 'apply' ? current === targetUrl : current === null) {
          return { ok: true, file, status: current ? 'applied' : 'not-applied', note: '目标状态已达成，未改动' };
        }
        const backup = backupFile(backupsRoot, editor.id, file);
        atomicWrite(file, spliceDshCordis(raw, { action, url: targetUrl }));
        return { ok: true, file, status: action === 'apply' ? 'applied' : 'not-applied', backup };
      }
      const parsed = readJson(file);
      if (parsed.error) return { ok: false, error: `配置文件解析失败，拒绝写入（${parsed.error}）；请手工处理后重试` };
      const current = readMcpUrlFromJson(parsed.data, spec.format);
      if (action === 'apply' ? current === targetUrl : current === null) {
        return { ok: true, file, status: current ? 'applied' : 'not-applied', note: '目标状态已达成，未改动' };
      }
      const backup = backupFile(backupsRoot, editor.id, file);
      writeMcpJson({ data: parsed.data, format: spec.format, action, url: targetUrl });
      atomicWrite(file, `${JSON.stringify(parsed.data, null, 2)}\n`);
      return { ok: true, file, status: action === 'apply' ? 'applied' : 'not-applied', backup };
    }

    if (target === 'rules') {
      const raw = existsSync(file) ? readFileSync(file, 'utf8') : '';
      const current = readRulesContent(raw);
      const body = action === 'apply' ? (String(content ?? '').trim() || DEFAULT_RULES) : null;
      if (action === 'apply' ? current === body : current === null) {
        return { ok: true, file, status: current ? 'applied' : 'not-applied', note: '目标状态已达成，未改动' };
      }
      const backup = backupFile(backupsRoot, editor.id, file);
      atomicWrite(file, spliceRules(raw, { action, content: body ?? DEFAULT_RULES }));
      return { ok: true, file, status: action === 'apply' ? 'applied' : 'not-applied', backup };
    }

    // hook（claude settings.json / zcode config.json / dsh 独占文件，按 format 分路）
    const commandText = action === 'apply' ? (String(command ?? '').trim() || editorDefaultHook(editor)) : null;
    if (spec.format === 'dsh-hooks') {
      // 钩子命令写本服务独占的 Claude 组结构文件（桥插件按 configPath 整读）；
      // 同一次 apply 把 content-only bundle 刷成最新并交给 dsh CLI link 安装。
      // dsh 启动时组合插件树、只读一次钩子配置，所以生效需要重启 DeepSeek Harness。
      if (!resolvedBundleDir) return { ok: false, error: '无法推导 dsh bundle 目录（缺少 lens CLI 入口）' };
      const backup = existsSync(file) ? backupFile(backupsRoot, editor.id, file) : null;
      const data = existsSync(file) ? (readJson(file).data ?? {}) : {};
      writeClaudeHooks({ data, action, command: commandText });
      atomicWrite(file, `${JSON.stringify(data, null, 2)}\n`);
      const changed = ensureBundleFiles({ bundleDir: resolvedBundleDir, hookConfigPath: file, enabled: action === 'apply' });
      let install = null;
      if (action === 'apply') {
        install = resolvedDshCli
          ? installDshBundle({ cli: resolvedDshCli, bundleDir: resolvedBundleDir })
          : { ok: false, error: '未找到 DeepSeek Harness 桌面版（dsh CLI）' };
      }
      const bundle = readBundleStatus({ home, bundleDir: resolvedBundleDir, hookConfigPath: file });
      const ok = action === 'apply' ? (install?.ok === true && bundle.installed && bundle.enabled) : true;
      return {
        ok,
        file: bundle.patchFile,
        status: action === 'apply' ? (ok ? 'applied' : 'not-applied') : 'not-applied',
        backup,
        changed,
        install: install ? { ok: install.ok, error: install.error ?? null, tail: install.output ?? null } : null,
        bundle,
        note: action === 'apply'
          ? (ok
            ? '钩子与 bundle 已就绪：重启 DeepSeek Harness 后，新会话开场即注入记忆。'
            : `bundle 已写入，但自动安装未完成：${install?.error ?? 'dsh CLI 安装失败'}。可在 dsh 插件页安装目录 ${resolvedBundleDir}。`)
          : '钩子已停用（bundle patch 置空）；重启 DeepSeek Harness 后生效。',
      };
    }
    const parsed = readJson(file);
    if (parsed.error) return { ok: false, error: `配置文件解析失败，拒绝写入（${parsed.error}）；请手工处理后重试` };
    const current = readHookCommand(parsed.data, spec.format);
    // zcode 的“目标状态已达成”还要求 runner 处于 enabled
    const runnerEnabled = spec.format === 'zcode-hooks' ? parsed.data?.hooks?.enabled === true : true;
    if (action === 'apply' ? (current === commandText && runnerEnabled) : current === null) {
      return { ok: true, file, status: current && runnerEnabled ? 'applied' : 'not-applied', note: '目标状态已达成，未改动' };
    }
    const backup = backupFile(backupsRoot, editor.id, file);
    if (spec.format === 'zcode-hooks') writeZcodeHooks({ data: parsed.data, action, command: commandText });
    // CodeBuddy 的 SessionStart 组带 matcher: startup 与 timeout: 60（与 kom 实测样张同形；
    // 向量检索路径给到十秒级，留足余量）
    else writeClaudeHooks({
      data: parsed.data,
      action,
      command: commandText,
      matcher: spec.format === 'codebuddy-hooks' ? 'startup' : null,
      timeout: spec.format === 'codebuddy-hooks' ? 60 : null,
    });
    atomicWrite(file, `${JSON.stringify(parsed.data, null, 2)}\n`);
    return {
      ok: true,
      file,
      status: action === 'apply' ? 'applied' : 'not-applied',
      backup,
      ...(spec.format === 'codebuddy-hooks'
        ? {
          note: action === 'apply'
            ? '钩子已写入。重启 CodeBuddy 后，新会话开场即注入记忆。'
            : '钩子已移除；其余钩子（含 kom）原样保留。',
        }
        : {}),
    };
  }

  return { listEditors, applyConfig, defaultRules: DEFAULT_RULES, defaultHookCommand: DEFAULT_HOOK_COMMAND, defaultUrl };
}

export { MCP_SERVER_KEY, RULES_START, RULES_END, HOOK_MARKER, DEFAULT_RULES, DEFAULT_HOOK_COMMAND, TARGET_NAMES, buildZcodeHookCommand };
