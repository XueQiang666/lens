// M37 记忆自动沉淀：编辑器会话 → 记忆候选。只读源文件，增量游标持久化在
// memory_collect_state（schema v4），产出走 saveMemory 的候选通道
//（status=candidate、trust=reported、embedding deferred）——未放行条目不进
// 检索/注入面（store 层 buildMemoryFilter 默认排除）。
//
// 抽取双腿（09 卡落地修订 3）：
// ① 启发式腿：用户消息文本里的标记行（LESSON:/教训：/决策：/约定：/NOTE:）——
//    机制保留兜底，探针实证当前会话产量 ≈0；
// ② LLM 腿：真实用户消息批量过本地 Ollama（复用 recap 的 /api/generate 客户端
//    形态），命中"持久事实"以模型重述句落候选。原文不落库也不进候选——进 prompt
//    的只有用户单条消息，候选 body 只含标记行原文或模型重述句（隐私边界）。
//
// 隐私边界（09 卡落地修订 4）：会话上下文、助手叙述、代码块、系统注入一律不读出
// 文本字段、不进 prompt、不落库。游标/状态 JSON 只存路径与计数，不存正文。
//
// LLM 失败语义（拍板）：失败/超时/禁用→本轮消息跳过并消费游标（记录 lastError
// 与 skippedMessages），不滞留不重试——探针证据表明用户消息以会话式问句为主，
// 为它们维护跨重启的待处理队列不值当；标记行与消息无关，始终即时处理、哈希去重
// 兜底重复。单轮消息配额（maxMessagesPerRun）用尽时游标停在配额边界，余量下轮续。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

import { contentHashOf, normalizeBody, saveMemory } from './store.mjs';
import { memoryProjectKey } from './project-key.mjs';
import { polish } from '../recap/llm.mjs';

const DSH_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const DEFAULT_SOURCES = {
  dsh: {
    root: () => join(homedir(), '.dsh', 'sessions'),
    pattern: /^session\.v\d+\.jsonl\.zstd$/,
    depth: 6,
    compressed: true,
  },
  raccoon: {
    root: () => join(homedir(), '.office-raccoon', 'agent', 'sessions'),
    pattern: /^session\.jsonl$/,
    depth: 6,
    compressed: false,
  },
};

// 标记行 → 条目 kind 映射。只认行首（探针实证：includes 级匹配会被 hook 注入的
// 规则文本自身污染）。
const MARKER_RULES = [
  { prefix: 'LESSON', kind: 'lesson' },
  { prefix: '教训', kind: 'lesson' },
  { prefix: '决策', kind: 'decision' },
  { prefix: '约定', kind: 'convention' },
  { prefix: 'NOTE', kind: 'note' },
];

const KIND_WHITELIST = new Set(['decision', 'convention', 'preference', 'fact', 'lesson', 'note']);

// 系统注入/上下文包装的特征前缀：dsh 的 runtime-context、agent-instructions 与
// 各家 harness 的 <system-reminder> 系列都经 user/message 通道进来，一律不当作
// 用户原话（探针 2 实证 dsh 一个会话 7 条 user/message 只有 2 条是真的）。
const INJECTED_PREFIXES = ['<', 'time sampled', '[time sampled'];

function newestFiles(root, depth, pattern, limit) {
  if (!existsSync(root)) return [];
  const out = [];
  const walk = (dir, level) => {
    if (out.length >= limit) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= limit) return;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (level < depth) walk(path, level + 1);
      } else if (pattern.test(entry.name)) {
        try {
          const stats = statSync(path);
          out.push({ path, mtimeMs: stats.mtimeMs, size: stats.size });
        } catch { /* vanished between readdir and stat */ }
      }
    }
  };
  walk(root, 0);
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs).slice(-limit);
}

// 多帧 zstd 整文件解码（逐帧解出，帧边界由调用方用行流拼接）。日级节奏下整文件
// 解码开销可忽略，换来游标语义的极简：行号即游标。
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
    } catch { /* torn/bad frame: skip; magic scan continues after it */ }
    pos = next < 0 ? raw.length : next;
  }
  return parts;
}

// 完整行流：文件不以 \n 结尾时最后一行视为 torn（还在写），不进入行数组——
// 游标因此永远不会停在半行上（M30 坏行/半行纪律的读取侧对位）。
function completeLines(text) {
  const endsWithNewline = text.endsWith('\n');
  const lines = text.split('\n');
  if (!endsWithNewline) lines.pop();
  return lines;
}

function extractTextFields(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text);
}

function isInjectedText(text) {
  const trimmed = text.trimStart().toLowerCase();
  return INJECTED_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function unwrapRecord(record) {
  // dsh 的消息体在 data（JSON 字符串）；raccoon 在 data（对象）。
  if (typeof record?.data === 'string') {
    try { return JSON.parse(record.data); } catch { return null; }
  }
  return record?.data ?? record;
}

function sessionIdentity(record, filePath) {
  const data = unwrapRecord(record) ?? {};
  const id = data.id ?? record.id ?? null;
  const cwd = data.cwd ?? record.cwd ?? null;
  if (id || cwd) return { id: id ? String(id) : null, cwd: cwd ? String(cwd) : null };
  // 会话头缺失时的路径回退：dsh 目录形态 <escaped-project>/session-<uuid>/
  const dirMatch = filePath.replaceAll('\\', '/').match(/session-([0-9a-f-]{16,})\//i);
  return { id: dirMatch ? dirMatch[1] : null, cwd: null };
}

// 从一条记录里取真实用户消息文本；null = 不是用户消息行，[] = 是但没有可用文本。
function userMessageTexts(sourceKey, record) {
  const data = unwrapRecord(record);
  if (!data) return null;
  if (sourceKey === 'dsh') {
    if (record.type !== 'user/message') return null;
    // dsh 用 source.kind 区分真人输入与系统注入（探针 2 实证）
    if (data.source?.kind && data.source.kind !== 'user') return null;
    return extractTextFields(data.content);
  }
  if (sourceKey === 'raccoon') {
    if (record.type !== 'user/message' && record.record_type !== 'user/message') return null;
    return extractTextFields(data.content ?? data.message?.content ?? data.text);
  }
  return null;
}

function parseJsonLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

// 纯扫描：解析 [from, end) 的行，产出标记候选与待 LLM 消息。原文只在此函数的
// 返回值里流转，调用方用完即弃。
function scanFile(sourceKey, text, { from = 0, capLeft, filePath } = {}) {
  const lines = completeLines(text);
  const markerCandidates = [];
  const messages = [];
  let session = null;
  let consumed = from;
  let capped = false;
  for (let i = from; i < lines.length; i += 1) {
    const record = parseJsonLine(lines[i]);
    if (!record) continue;
    if (record.type === 'session') session = sessionIdentity(record, filePath);
    const texts = userMessageTexts(sourceKey, record);
    if (texts === null) { consumed = i + 1; continue; }
    let handled = false;
    for (const rawText of texts) {
      const body = String(rawText ?? '').trim();
      if (!body || isInjectedText(body)) continue;
      const marker = MARKER_RULES.find((rule) => new RegExp(`^\\s*${rule.prefix}\\s*[:：]`, 'i').test(body));
      if (marker) {
        markerCandidates.push({ kind: marker.kind, body, lineIdx: i });
        consumed = i + 1;
        handled = true;
        break;
      }
      if (body.length < 2 || body.length > 500) { consumed = i + 1; handled = true; break; }
      if (messages.length >= capLeft) { capped = true; break; }
      messages.push({ text: body, lineIdx: i, session });
      consumed = i + 1;
      handled = true;
      break;
    }
    if (capped) break;
    if (!handled) consumed = i + 1;
  }
  return { lines: lines.length, session, markerCandidates, messages, consumed, capped };
}

function readState(db, source) {
  const row = db.prepare('SELECT state_json FROM memory_collect_state WHERE source = ?').get(source);
  if (!row) return { files: {} };
  try {
    const state = JSON.parse(row.state_json);
    return { files: state.files ?? {}, lastRunAt: state.lastRunAt ?? null, lastError: state.lastError ?? null, stats: state.stats ?? {} };
  } catch {
    return { files: {} };
  }
}

function writeState(db, source, state, now) {
  db.prepare(
    'INSERT INTO memory_collect_state(source, state_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(source) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at',
  ).run(source, JSON.stringify(state), now);
}

function saveCandidate(db, { source, sessionId, projectKey, kind, body }, stats) {
  // 拒绝过的候选不复活（08 卡"已处置条目不复活"语义的采集侧对位）：
  // 同文归档条目存在时跳过，游标照常推进。
  const outcome = db.prepare("SELECT 1 AS hit FROM memory_item WHERE content_hash = ? AND status = 'archived'").get(contentHashOf(normalizeBody(body)))
    ? { skipped: 'rejected-before' }
    : saveMemory(db, {
        kind: kind ?? 'note',
        scope: projectKey ? 'project' : 'global',
        projectKey: projectKey ?? null,
        sessionId: sessionId ? `${source}:${sessionId}` : null,
        title: body.slice(0, 40),
        body,
        source: `auto-${source}`,
        trust: 'reported',
        tags: ['auto-candidate', source],
      }, { status: 'candidate', embeddingStatus: 'deferred' });
  if (outcome.skipped) stats.skippedRejected += 1;
  else if (outcome.ok && outcome.created) stats.candidatesCreated += 1;
  else if (outcome.ok) stats.deduped += 1;
  else stats.failed += 1;
}

function projectKeyFor(cwd) {
  return cwd ? memoryProjectKey(cwd) : null;
}

function buildExtractionPrompt(messages) {
  const system = [
    '你是严谨的本地记忆整理助手。输入是编码会话里用户的原话消息。判断每条是否表达"持久事实"：决策（拍板了什么）、约定（以后怎么做）、偏好（喜欢/讨厌什么）、项目事实（环境/部署/负责人）。一次性的问题、任务指派、闲聊都不是持久事实。只能基于原话重述，不得编造原文没有的事实。',
    '输出严格 JSON，不要输出任何其他文字：',
    '{"facts":[{"ref":<消息序号>,"statement":"<一句事实重述，简体中文，不超过60字>","kind":"decision|convention|preference|fact"}]}',
    '没有命中时输出 {"facts":[]}',
  ].join('\n');
  const user = messages.map((msg, index) => `${index + 1}. ${msg.text}`).join('\n');
  return { system, user };
}

function parseFactsPayload(text) {
  const cleaned = String(text ?? '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  try {
    const payload = JSON.parse(cleaned.slice(start, end + 1));
    return Array.isArray(payload?.facts) ? payload.facts : [];
  } catch {
    return [];
  }
}

export async function runMemoryCollect(db, memoryConfigValue, {
  fetchImpl = globalThis.fetch,
  now = new Date().toISOString(),
  nowMs = Date.now(),
  sources = ['dsh', 'raccoon'],
} = {}) {
  const cfg = memoryConfigValue.collect ?? {};
  const summary = { startedAt: now, sources: [], changed: false };

  for (const sourceKey of sources) {
    const sourceCfg = cfg.sources?.[sourceKey] ?? {};
    if (sourceCfg.enabled === false) continue;
    const registry = DEFAULT_SOURCES[sourceKey];
    if (!registry) continue;
    const root = sourceCfg.root ?? registry.root();
    const state = readState(db, sourceKey);
    const stats = { scanned: 0, messages: 0, candidatesCreated: 0, deduped: 0, skippedRejected: 0, skippedMessages: 0, failed: 0, llmRuns: 0 };
    let capLeft = Math.max(1, Number(cfg.maxMessagesPerRun ?? 20));
    let lastError = null;

    const files = newestFiles(root, registry.depth, registry.pattern, Number(sourceCfg.maxFiles ?? 50));
    const nextFiles = {};
    const pendingCandidates = [];

    for (const file of files) {
      const prev = state.files[file.path] ?? null;
      if (prev && prev.size === file.size && prev.mtimeMs === file.mtimeMs) {
        nextFiles[file.path] = prev;
        continue;
      }
      stats.scanned += 1;
      let text;
      try {
        text = registry.compressed ? decodeDshSession(file.path).join('') : readFileSync(file.path, 'utf8');
      } catch (error) {
        // 读失败隔离（D15 教训）：该文件下轮重试，游标不动，不拖垮整源
        lastError = `${file.path}: ${String(error?.message ?? error).slice(0, 160)}`;
        if (prev) nextFiles[file.path] = prev;
        continue;
      }

      const scan = scanFile(sourceKey, text, { from: prev?.linesDone ?? 0, capLeft, filePath: file.path });
      capLeft -= scan.messages.length;
      const sessionId = scan.session?.id ?? prev?.sessionId ?? null;
      const cwd = scan.session?.cwd ?? prev?.cwd ?? null;
      const projectKey = projectKeyFor(cwd);

      for (const marker of scan.markerCandidates) {
        pendingCandidates.push({ source: sourceKey, sessionId, projectKey, kind: marker.kind, body: marker.body });
      }
      stats.messages += scan.messages.length;

      if (scan.messages.length > 0) {
        if (cfg.llmEnabled === false) {
          stats.skippedMessages += scan.messages.length;
        } else {
          stats.llmRuns += 1;
          try {
            const { system, user } = buildExtractionPrompt(scan.messages);
            const result = await polish({
              model: cfg.llmModel,
              baseUrl: cfg.llmBaseUrl,
              system,
              prompt: user,
              fetchImpl,
              timeoutMs: Number(cfg.llmTimeoutMs ?? 120000),
            });
            for (const fact of parseFactsPayload(result.text)) {
              const ref = Number(fact?.ref);
              const statement = String(fact?.statement ?? '').trim();
              if (!statement || statement.length > 200 || !Number.isFinite(ref) || !scan.messages[ref - 1]) continue;
              pendingCandidates.push({
                source: sourceKey,
                sessionId,
                projectKey,
                kind: KIND_WHITELIST.has(fact.kind) ? fact.kind : 'fact',
                body: statement,
              });
            }
          } catch (error) {
            // 失败即跳过本轮消息（拍板：不滞留），游标照常推进
            lastError = `llm: ${String(error?.message ?? error).slice(0, 160)}`;
            stats.skippedMessages += scan.messages.length;
          }
        }
      }

      // 超长/注入/标记/已消费消息行都计入 consumed；cap 停在配额边界等下轮
      nextFiles[file.path] = {
        size: file.size,
        mtimeMs: file.mtimeMs,
        linesDone: Math.max(prev?.linesDone ?? 0, scan.consumed),
        sessionId,
        cwd,
      };
    }

    for (const candidate of pendingCandidates) {
      saveCandidate(db, candidate, stats);
    }

    writeState(db, sourceKey, { ...state, files: nextFiles, lastRunAt: now, lastError, stats: { ...stats, lastRunAt: now } }, now);
    summary.sources.push({ source: sourceKey, files: files.length, ...stats, lastError });
    if (stats.candidatesCreated > 0 || stats.failed > 0) summary.changed = true;
  }

  return summary;
}

// serve 常驻 worker：默认每日一轮（memory.collect.intervalHours），进程内 60s
// 心跳做门控，不与用量采集 1s/5s tick 共节奏（M15 CPU 承诺不受影响）；启动 15s
// 后补跑一轮做增量追平。
export function createCollectWorker(db, memoryConfigValue, { onWrite = null, fetchImpl = globalThis.fetch } = {}) {
  const cfg = memoryConfigValue.collect ?? {};
  let timer = null;
  let bootTimer = null;
  let running = false;
  let lastRunAt = 0;

  const maybeRun = async (force = false) => {
    if (running || cfg.enabled === false) return null;
    const intervalMs = Math.max(1, Number(cfg.intervalHours ?? 24)) * 3600000;
    if (!force && Date.now() - lastRunAt < intervalMs) return null;
    running = true;
    try {
      const summary = await runMemoryCollect(db, memoryConfigValue, { fetchImpl });
      lastRunAt = Date.now();
      if (summary.changed && onWrite) onWrite({ action: 'collect', sources: summary.sources.map((entry) => entry.source) });
      return summary;
    } catch (error) {
      lastRunAt = Date.now();
      return { error: String(error?.message ?? error) };
    } finally {
      running = false;
    }
  };

  return {
    start() {
      if (timer) return;
      bootTimer = setTimeout(() => { void maybeRun(); }, 15000);
      timer = setInterval(() => { void maybeRun(); }, 60000);
    },
    runNow: () => maybeRun(true),
    stop() {
      if (bootTimer) clearTimeout(bootTimer);
      if (timer) clearInterval(timer);
      bootTimer = null;
      timer = null;
    },
  };
}
