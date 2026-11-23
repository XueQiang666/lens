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
export function currentCliContext(query = '本项目约定与历史决策') {
  const cli = join(ROOT, 'src', 'cli.mjs');
  const run = spawnSync(process.execPath, [cli, 'memory', 'recall', '--hook', '--project', ROOT, '--hook-marker', 'lens memory recall', query], {
    encoding: 'utf8',
    timeout: 120000,
    cwd: ROOT,
  });
  if (run.status !== 0) return { ok: false, error: String(run.stderr ?? '').slice(0, 400) };
  try {
    const parsed = JSON.parse(run.stdout);
    return { ok: true, context: parsed.additionalContext ?? '', bytes: Buffer.byteLength(parsed.additionalContext ?? '', 'utf8') };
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

export function main(argv = process.argv.slice(2)) {
const [mode, arg] = argv;
if (mode === 'zcode') return reportZcode({ compare: false });
else if (mode === 'dsh') return reportDsh();
else if (mode === 'compare') {
  if (arg === 'zcode') return reportZcode({ compare: true });
  else if (arg === 'dsh') return reportDsh();
  else { console.log('compare 需要指明编辑器：zcode | dsh'); process.exit(2); }
} else {
  console.log('用法: node scripts/hook-inject-probe.mjs <zcode|dsh|compare> [zcode|dsh]');
  return 2;
}
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) process.exit(main());

