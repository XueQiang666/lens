// 真机注入取证：从编辑器自己的账本里找“钩子真的注入了”的证据。
//
// 用法：
//   node scripts/hook-inject-probe.mjs zcode           # ZCode：查 model-io 请求体
//   node scripts/hook-inject-probe.mjs dsh             # DSH：查会话 agent/inbox/spliced
//   node scripts/hook-inject-probe.mjs compare zcode   # 把最近一次注入与当前 CLI 输出逐字比对
//
// 为什么不用编辑器自己的日志行：ZCode 只对“插件来源”的钩子写 hook.run.* 日志，
// 配置来源的钩子不落执行行，只能从“进模型请求的正文”反证。DSH 同理——注入落在
// 会话事件流里，不在进程日志里。
//
// 纪律：只读。不写任何源文件、不调模型、不联网（compare 模式只跑本地 CLI recall）。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { zstdDecompressSync } from 'node:zlib';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOOK_LABEL = 'SessionStart hook additional context:';
const DSH_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function messageText(message) {
  const content = message?.content;
  if (Array.isArray(content)) return content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('');
  if (typeof content === 'string') return content;
  return '';
}

// ZCode 把每次真实模型请求整包落盘在 ~/.zcode/cli/rollout/model-io-sess_<id>.jsonl
export function zcodeInjections() {
  const dir = join(homedir(), '.zcode', 'cli', 'rollout');
  if (!existsSync(dir)) return { dir, rows: [], reason: 'rollout 目录不存在' };
  const rows = [];
  for (const name of readdirSync(dir)) {
    if (!/^model-io-sess_[a-f0-9-]+\.jsonl$/.test(name)) continue;
    const file = join(dir, name);
    for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const messages = record?.request?.messages ?? [];
      const index = messages.findIndex((message) => messageText(message).includes(HOOK_LABEL));
      if (index === -1) continue;
      const text = messageText(messages[index]);
      let payload = text.slice(text.indexOf(HOOK_LABEL) + HOOK_LABEL.length);
      payload = payload.replace(/^\s*<system-reminder>\s*/, '');
      const end = payload.lastIndexOf('</system-reminder>');
      if (end >= 0) payload = payload.slice(0, end);
      payload = payload.replace(/^\n/, '').replace(/\n$/, '');
      rows.push({
        file,
        sessionId: record.sessionId ?? null,
        startedAt: record.startedAt ?? null,
        messageIndex: index,
        messageBytes: Buffer.byteLength(text, 'utf8'),
        payloadBytes: Buffer.byteLength(payload, 'utf8'),
        payload,
        // 规则块与钩子块必须分得开：规则来自 AGENTS.md，钩子来自 recall 输出
        rulesMessageIndex: messages.findIndex((message) => messageText(message).includes('lens-memory:start')),
      });
    }
  }
  rows.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  return { dir, rows };
}

function decodeDshSession(filePath) {
  const raw = readFileSync(filePath);
  const parts = [];
  let pos = 0;
  while (pos < raw.length) {
    const idx = raw.indexOf(DSH_MAGIC, pos);
    if (idx < 0) break;
    const next = raw.indexOf(DSH_MAGIC, idx + 4);
    try {
      parts.push(zstdDecompressSync(next < 0 ? raw.subarray(idx) : raw.subarray(idx, next)).toString('utf8'));
    } catch { /* torn frame: skip, keep scanning */ }
    pos = next < 0 ? raw.length : next;
  }
  return parts.join('');
}

export function dshInjections() {
  const root = join(homedir(), '.dsh', 'sessions');
  if (!existsSync(root)) return { dir: root, rows: [], reason: 'sessions 根不存在' };
  const rows = [];
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name === 'session.v4.jsonl.zstd') files.push(full);
    }
  };
  walk(root, 0);
  for (const file of files) {
    let text = '';
    try { text = decodeDshSession(file); } catch { continue; }
    // kom 时期也走同一条桥（source.kind 同样是 hooks-claude-code），必须按内容区分：
    // lens 的注入带“记忆中心 / memory_search”，kom 的带 “kom boot”。
    // 体积只算 inserted 载荷本身——整行还包着 JSON 结构，会把序列化开销算成注入体积。
    const spliced = [];
    for (const line of text.split('\n')) {
      if (!line.includes('hooks-claude-code')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      let data = event.data;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { data = null; }
      }
      for (const entry of data?.inserted ?? []) {
        if (entry?.source?.kind !== 'hooks-claude-code') continue;
        const payload = (entry.content ?? []).map((part) => part?.text ?? '').join('');
        spliced.push({ payload, bytes: Buffer.byteLength(payload, 'utf8'), chars: payload.length });
      }
    }
    if (spliced.length === 0) continue;
    // 分类口径（不要用“记忆中心”——那是规则块 AGENTS.md 的标记，recall 输出里没有）：
    //   lens：recall 输出的分条记忆——首字符为 “- ” 且标题行带 [tag, tag] 形态；
    //   kom ：以 “# kom boot” 开头的注入清单。
    const isKomPayload = (payload) => payload.trimStart().startsWith('# kom boot');
    const isLensPayload = (payload) => !isKomPayload(payload)
      && payload.trimStart().startsWith('- ')
      && /\[[a-z][^\]]*\]/.test(payload.slice(0, payload.indexOf('\n') > 0 ? payload.indexOf('\n') : payload.length));
    const lens = spliced.filter((entry) => isLensPayload(entry.payload));
    const kom = spliced.filter((entry) => isKomPayload(entry.payload));
    rows.push({
      file,
      mtime: statSync(file).mtime.toISOString(),
      hookSplices: spliced.length,
      lensInjections: lens.length,
      komInjections: kom.length,
      lensBytes: lens.map((entry) => entry.bytes),
      lensChars: lens.map((entry) => entry.chars),
    });
  }
  rows.sort((a, b) => a.mtime.localeCompare(b.mtime));
  return { dir: root, rows };
}

export function normalizeHookText(text) {
  return text.replace(/\s+/g, ' ').trim();
}

// 当前 CLI 的钩子输出：与编辑器执行的是同一条命令，只是 project 参数换成当前目录
export function currentCliContext(query = '本项目约定与历史决策', { format = null, projectEnv = null } = {}) {
  const cli = join(ROOT, 'src', 'cli.mjs');
  // --hook-format=claude 时输出 {continue, hookSpecificOutput.additionalContext}，
  // 与 CodeBuddy / dsh 消费的形态一致；项目目录优先走环境变量形态，和写入的钩子命令同构。
  const args = [cli, 'memory', 'recall', '--hook', '--hook-marker', 'lens memory recall'];
  if (format) args.push(`--hook-format=${format}`);
  if (projectEnv) args.push('--project-env', projectEnv);
  else args.push('--project', ROOT);
  args.push(query);
  const run = spawnSync(process.execPath, args, {
    encoding: 'utf8',
    timeout: 120000,
    cwd: ROOT,
    // --project-env 读的是进程环境；不复用编辑器现场，只给本仓库路径，保证可复算
    env: projectEnv ? { ...process.env, [projectEnv]: ROOT } : process.env,
  });
  if (run.status !== 0) return { ok: false, error: String(run.stderr ?? '').slice(0, 400) };
  try {
    const parsed = JSON.parse(run.stdout);
    const context = parsed?.hookSpecificOutput?.additionalContext ?? parsed.additionalContext ?? '';
    return { ok: true, context, bytes: Buffer.byteLength(context, 'utf8') };
  } catch (error) {
    return { ok: false, error: `output is not JSON: ${error?.message}` };
  }
}

function reportZcode({ compare }) {
  const { dir, rows } = zcodeInjections();
  console.log(`# ZCode 钩子注入取证（${dir}）`);
  if (rows.length === 0) {
    console.log('结果：未找到任何钩子注入。该格不能标“真机通过”。');
    return 1;
  }
  console.log(`结果：${rows.length} 次会话带 SessionStart 钩子注入。`);
  for (const row of rows) {
    console.log(`  session ${row.sessionId}`);
    console.log(`    startedAt=${row.startedAt} msgIndex=${row.messageIndex} msgBytes=${row.messageBytes} payloadBytes=${row.payloadBytes} rulesMsg=${row.rulesMessageIndex}`);
  }
  if (!compare) return 0;
  const latest = rows[rows.length - 1];
  const cli = currentCliContext();
  if (!cli.ok) {
    console.log(`compare 失败：${cli.error}`);
    return 1;
  }
  // ZCode 会在每条 item 前补 “#N\n” 编号；去掉编号后应与当前 CLI 输出逐字相同
  const stripped = latest.payload.replace(/^\s*#\d+\s*/, '');
  const equal = normalizeHookText(stripped) === normalizeHookText(cli.context);
  console.log(`compare：注入 ${latest.payloadBytes} 字节（去 #N 后 ${Buffer.byteLength(stripped, 'utf8')}）vs 当前 CLI ${cli.bytes} 字节 → ${equal ? 'EQUAL' : 'DIFF'}`);
  if (!equal) {
    let i = 0;
    const a = normalizeHookText(stripped);
    const b = normalizeHookText(cli.context);
    while (i < Math.min(a.length, b.length) && a[i] === b[i]) i += 1;
    console.log(`  首个分歧点 ${i}`);
    console.log(`  injected: ${JSON.stringify(a.slice(Math.max(0, i - 60), i + 100))}`);
    console.log(`  cli     : ${JSON.stringify(b.slice(Math.max(0, i - 60), i + 100))}`);
    console.log('  （若接力棒在此期间更新过，这是“按当时内容生成”的正常差异，不算失败）');
  }
  return equal ? 0 : 2;
}

function reportDsh() {
  const { dir, rows } = dshInjections();
  console.log(`# DSH 钩子注入取证（${dir}）`);
  const lensRows = rows.filter((row) => row.lensInjections > 0);
  console.log(`结果：${rows.length} 个会话有 hooks-claude-code 事件；其中含 lens 注入的 ${lensRows.length} 个。`);
  for (const row of lensRows) {
    console.log(`  ${row.mtime}  lensInjections=${row.lensInjections} kom=${row.komInjections} bytes=${row.lensBytes.join('/')}`);
    console.log(`    ${row.file}`);
  }
  if (lensRows.length === 0) {
    console.log('未找到 lens 注入（现存事件可能全是 kom 时期记录）。该格不能标“真机通过”。');
    return 1;
  }
  return 0;
}

// CodeBuddy：钩子执行日志在 AppData/Roaming/CodeBuddy CN/logs/<启动戳>/window*/exthost/
// Tencent-Cloud.coding-copilot/*.log（[HookExecutor] 行），注入内容则落在会话消息里：
// AppData/Local/CodeBuddyExtension/Data/<uid>/CodeBuddyIDE/<uid>/history/<user>/<conv>/messages/
// 的 user 消息，注入块包在 <system_reminder> 里、紧邻 <user_query>。
// 两处都读，才能证明“执行了”且“内容真的是 lens 的”。
export function codebuddyInjections() {
  const logsRoot = join(homedir(), 'AppData', 'Roaming', 'CodeBuddy CN', 'logs');
  const dataRoot = join(homedir(), 'AppData', 'Local', 'CodeBuddyExtension', 'Data');
  const runs = [];
  if (existsSync(logsRoot)) {
    for (const stamp of readdirSync(logsRoot)) {
      const dir = join(logsRoot, stamp);
      let windows = [];
      try { windows = readdirSync(dir).filter((name) => name.startsWith('window')); } catch { continue; }
      for (const win of windows) {
        const logDir = join(dir, win, 'exthost', 'Tencent-Cloud.coding-copilot');
        if (!existsSync(logDir)) continue;
        for (const name of readdirSync(logDir)) {
          if (!name.endsWith('.log')) continue;
          const text = readFileSync(join(logDir, name), 'utf8');
          if (!text.includes('lens memory recall')) continue;
          const executed = text.split('\n').filter((line) => line.includes('[HookExecutor]') && line.includes('lens memory recall'));
          const contextLines = text.split('\n').filter((line) => line.includes('SessionStart hook provided additional context'));
          runs.push({
            stamp,
            window: win,
            file: join(logDir, name),
            executed: executed.length,
            executedAt: executed.map((line) => line.trim().slice(0, 23)),
            contextProvided: contextLines.length,
          });
        }
      }
    }
  }
  // 会话消息：注入块以 <system_reminder> 开头、<EXTREMELY_IMPORTANT> 前结束（同一 reminder 里
  // 还并入了 superpowers 插件的注入，必须切开，否则会把别人的内容算成 lens 的）
  const conversations = [];
  const walk = (dir, depth) => {
    // 目录层级：Data/<uid>/CodeBuddyIDE/<uid>/history/<workspace>/<conversation>/messages/*.json
    // 已经是 7 层，深度上限给到 9，否则会静默漏掉全部对话
    if (depth > 9 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.endsWith('.json')) {
        let record;
        try { record = JSON.parse(readFileSync(full, 'utf8')); } catch { continue; }
        if (record?.role !== 'user' || typeof record.message !== 'string') continue;
        let inner;
        try { inner = JSON.parse(record.message); } catch { continue; }
        const parts = Array.isArray(inner?.content) ? inner.content : [];
        const text = parts.map((part) => part?.text ?? '').join('');
        if (!text.includes('<system_reminder>')) continue;
        const start = text.lastIndexOf('<system_reminder>') + '<system_reminder>'.length;
        const cut = text.indexOf('<EXTREMELY_IMPORTANT>', start);
        const end = text.indexOf('</system_reminder>', start);
        const stop = cut > 0 && cut < (end > 0 ? end : text.length) ? cut : end;
        if (stop < 0) continue;
        const payload = text.slice(start, stop).replace(/^\n/, '').replace(/\n$/, '');
        // lens 的 recall 载荷以“- 标题 [tag, tag]”开头；不是这个形态的（例如插件注入）跳过
        if (!payload.trimStart().startsWith('- ')) continue;
        conversations.push({
          file: full,
          createdAt: record.createdAt ?? null,
          bytes: Buffer.byteLength(payload, 'utf8'),
          chars: payload.length,
          payload,
        });
      }
    }
  };
  walk(dataRoot, 0);
  conversations.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return { logsRoot, dataRoot, runs, conversations };
}

function reportCodebuddy({ compare }) {
  const { runs, conversations } = codebuddyInjections();
  console.log('# CodeBuddy 钩子取证（logs + 会话消息）');
  console.log(`HookExecutor 执行 lens 钩子的启动次数：${runs.length}；其中报出 additional context 的：${runs.filter((r) => r.contextProvided > 0).length}`);
  for (const run of runs.slice(-4)) {
    console.log(`  ${run.stamp}/${run.window}  executed=${run.executed} contextProvided=${run.contextProvided}  at ${run.executedAt.join(', ')}`);
  }
  console.log(`会话消息里带 lens 注入块的对话：${conversations.length}`);
  for (const conv of conversations.slice(-3)) {
    console.log(`  ${conv.createdAt}  bytes=${conv.bytes} chars=${conv.chars}`);
    console.log(`    ${conv.file}`);
  }
  if (runs.length === 0 && conversations.length === 0) {
    console.log('未找到 lens 钩子的执行或注入记录。该格不能标“真机通过”。');
    return 1;
  }
  if (!compare) return 0;
  const latest = conversations[conversations.length - 1];
  if (!latest) {
    console.log('compare 失败：没有可比的注入块');
    return 1;
  }
  const cli = currentCliContext();
  if (!cli.ok) {
    console.log(`compare 失败：${cli.error}`);
    return 1;
  }
  const equal = normalizeHookText(latest.payload) === normalizeHookText(cli.context);
  console.log(`compare：注入 ${latest.bytes} 字节 vs 当前 CLI ${cli.bytes} 字节 → ${equal ? 'EQUAL' : 'DIFF'}`);
  return equal ? 0 : 2;
}

export function main(argv = process.argv.slice(2)) {
const [mode, arg] = argv;
if (mode === 'zcode') return reportZcode({ compare: false });
else if (mode === 'dsh') return reportDsh();
else if (mode === 'codebuddy') return reportCodebuddy({ compare: false });
else if (mode === 'compare') {
  if (arg === 'zcode') return reportZcode({ compare: true });
  else if (arg === 'dsh') return reportDsh();
  else if (arg === 'codebuddy') return reportCodebuddy({ compare: true });
  else { console.log('compare 需要指明编辑器：zcode | dsh | codebuddy'); return 2; }
} else {
  console.log('用法: node scripts/hook-inject-probe.mjs <zcode|dsh|codebuddy|compare> [zcode|dsh|codebuddy]');
  return 2;
}
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) process.exit(main());

