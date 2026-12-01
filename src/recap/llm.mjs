import { redactAccountText } from '../accounts/redact.mjs';

export const DEFAULT_RECAP_MODEL = 'qwen3.5-9b-writer-tolerant:latest';
export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';

function shortTime(ms) {
  const d = new Date(ms);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// Flattens clean human messages in time order. Bodies stay in memory and are
// sent only after an explicit destination policy check and redaction.
export function resolveLlmDestination(baseUrl = DEFAULT_OLLAMA_URL, { allowRemote = false } = {}) {
  let parsed;
  try { parsed = new URL(baseUrl); } catch { throw new Error('invalid Ollama base URL'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
    throw new Error('Ollama base URL must be an http(s) URL without credentials or a fragment');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  if (!loopback && !allowRemote) throw new Error('remote Ollama endpoints require recap.allowRemote=true or --allow-remote-llm');
  if (!loopback && parsed.protocol !== 'https:') throw new Error('remote Ollama endpoints must use https');
  return { endpoint: `${parsed.toString().replace(/\/+$/, '')}/api/generate`, origin: parsed.origin, loopback };
}

export function buildPolishMessages(sessions, { maxChars = 24000 } = {}) {
  const rows = [];
  for (const session of sessions) {
    for (const item of session.human) {
      if (!item.clean) continue;
      rows.push({ ts: item.ts, project: session.project, text: item.text });
    }
  }
  rows.sort((a, b) => a.ts - b.ts);
  let chosen = rows;
  let truncated = false;
  // Even sampling keeps the whole week represented instead of only the tail.
  while (chosen.length && chosen.reduce((sum, row) => sum + row.text.length + 20, 0) > maxChars && chosen.length > 1) {
    chosen = chosen.filter((_, index) => index % 2 === 0);
    truncated = true;
  }
  const messages = chosen.map((row) => `[${shortTime(row.ts)}] ${row.project} | ${row.text}`);
  return { messages, count: messages.length, totalMessages: rows.length, truncated };
}

export function buildPolishPrompt({ skeletonMd, messages }) {
  const system = [
    '你是严谨的中文工作日志整理助手。规则：',
    '1. 只能使用用户给出的证据，不得编造未出现的事实、项目、文件、框架或数字。',
    '2. 证据不足时写“证据不足”，不要猜测；拿不准的产品名一律不写。',
    '3. 待办只能从骨架统计的“待办候选”里挑选并改写，不得新增；每条附不超过 20 字的原话引用。',
    '4. 输出简体中文 Markdown，不用“首先/其次/最后”套话。',
  ].join('\n');
  const user = [
    '【任务】根据下面的骨架统计与真人输入原话，写出一周工作叙述：',
    '一、本周主线：3-5 条，每条一句话，标注项目名。',
    '二、各项目进展：按证据概括每个有活动的项目做了什么，引用骨架里的关键数字（如工具调用、改动文件）不要超过两个。',
    '三、待办候选：最多 5 条，只能从骨架的待办候选中挑；格式“- [ ] 事项（原话：“…”）”；没有就写“无”。',
    '总字数 500-800 字。',
    '',
    '【骨架统计】',
    skeletonMd,
    '',
    `【真人输入原话】（共 ${messages.length} 条，按时间排序）`,
    messages.join('\n'),
    '',
    '【输出】只输出三段正文，不要解释过程。',
  ].join('\n');
  return { system, user, promptChars: system.length + user.length };
}

export const MAX_LLM_RESPONSE_BYTES = 2 * 1024 * 1024;

async function readLimitedResponse(response, maxBytes) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error('ollama response exceeded the size limit');
  if (!response.body?.getReader) {
    // Test doubles and older fetch polyfills may expose only text() or json().
    const text = typeof response.text === 'function'
      ? await response.text()
      : JSON.stringify(await response.json());
    if (Buffer.byteLength(text) > maxBytes) throw new Error('ollama response exceeded the size limit');
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('ollama response exceeded the size limit');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function polish({
  model = DEFAULT_RECAP_MODEL,
  baseUrl = DEFAULT_OLLAMA_URL,
  system,
  prompt,
  fetchImpl = fetch,
  timeoutMs = 600000,
  maxResponseBytes = MAX_LLM_RESPONSE_BYTES,
  destination = resolveLlmDestination(baseUrl),
}) {
  const startedAt = Date.now();
  let response;
  try {
    response = await fetchImpl(destination.endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model,
      system: redactAccountText(system),
      prompt: redactAccountText(prompt),
      stream: false,
      think: false,
      keep_alive: '0',
      options: { num_ctx: 16384, num_predict: 1400, temperature: 0.4, top_p: 0.9, repeat_penalty: 1.05 },
    }),
    });
  } catch (error) {
    const cause = error?.cause?.code ?? error?.name ?? error?.message ?? 'unknown';
    throw new Error(`ollama request failed (${cause}) at ${destination.origin}`);
  }
  if (!response.ok) {
    const detail = await readLimitedResponse(response, maxResponseBytes).catch(() => '');
    const safe = redactAccountText(detail).slice(0, 200);
    throw new Error(`ollama HTTP ${response.status}${safe ? `: ${safe}` : ''}`);
  }
  const raw = await readLimitedResponse(response, maxResponseBytes);
  let data;
  try { data = JSON.parse(raw); } catch { throw new Error('ollama returned invalid JSON'); }
  const text = String(data.response ?? '').trim();
  if (!text) throw new Error('ollama returned an empty response');
  return {
    text,
    model,
    destination,
    elapsedMs: Date.now() - startedAt,
    stats: {
      promptEvalCount: data.prompt_eval_count ?? null,
      evalCount: data.eval_count ?? null,
      loadMs: data.load_duration ? Math.round(data.load_duration / 1e6) : null,
      evalMs: data.eval_duration ? Math.round(data.eval_duration / 1e6) : null,
    },
  };
}